// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title RebalanceVault
/// @notice Holds a quote token (USDT) and up to four assets. Each asset trades only against the
///         quote token, in one pool the owner chose. The bot key may trade an asset only toward
///         the owner's target weight, within size caps and one-sided price guards. Once an asset
///         has drifted past the keeper band anyone may trigger the rebalance, so the portfolio
///         returns toward its targets even when the off-chain agent is offline.
/// @dev AgentExecutor limits how much the operator may trade and at what price. This contract
///      also limits the direction. It has no upgrade path and no arbitrary call, and tokens
///      leave only to the owner.
contract RebalanceVault {
    // ------------------------------------------------------------------ types
    struct Asset {
        address token;
        address pool; // token/quote pool; token must be token0 or token1
        address oracle; // optional Chainlink-style feed (USD per token); 0 = skip
        uint16 targetBps; // target weight of total value, bps
        bool tokenIsToken0;
        uint8 tokenDecimals;
    }

    /// @dev One asset as the owner configures it. Token ordering and decimals are read from the chain.
    struct AssetConfig {
        address token;
        address pool;
        address oracle;
        uint16 targetBps;
    }

    struct Limits {
        uint32 twapWindow; // seconds, e.g. 1800
        uint16 minDriftBps; // bot may trade an asset only if |w - target| >= this
        uint16 crossTolBps; // a trade may overshoot the target by at most this
        uint16 keeperBandBps; // anyone may rebalance if |w - target| >= this
        uint16 maxSlippageBps; // execution vs TWAP, one-sided (only "worse" is blocked)
        uint16 maxImpactTicks; // pool price may not be pushed past TWAP +/- this (1 tick ~ 1 bps)
        uint16 maxOracleDevBps; // execution vs oracle, one-sided; 0 = skip
        uint32 maxOracleAge; // seconds
        uint128 maxTradeQuote; // per trade, quote-token raw units
        uint128 dailyQuoteLimit; // per UTC day, quote-token raw units
    }

    /// @dev One trade in flight, kept in memory between the swap and its checks.
    struct Trade {
        bool buyAsset;
        uint160 twapSqrt;
        uint256 others; // quote value of the other assets
        uint256 wBefore; // parts per million
        uint256 actualIn;
        uint256 amountOut;
    }

    // ------------------------------------------------------------------ storage
    address public owner;
    address public pendingOwner;
    address public bot;
    bool public paused;
    address public immutable quote;
    uint8 public immutable quoteDecimals;

    Asset[] internal _assets;
    Limits public limits;

    uint256 public currentDay;
    uint256 public usedToday;

    // Set only while a swap is in flight. The callback pays this pool once, in this token, up to this amount.
    address private _activePool;
    address private _activeTokenIn;
    uint256 private _activeMaxIn;

    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    // ------------------------------------------------------------------ events
    event Rebalanced(
        uint256 indexed assetIndex,
        bool indexed buyAsset,
        address indexed caller,
        uint256 amountIn,
        uint256 amountOut,
        uint256 weightBeforePpm,
        uint256 weightAfterPpm,
        uint256 twapPriceQ96, // quote raw per asset raw, X96
        bytes32 reasonHash
    );
    event AssetSet(uint256 indexed index, address token, address pool, address oracle, uint16 targetBps);
    event LimitsSet(Limits limits);
    event BotSet(address bot);
    event Paused(address by);
    event Unpaused();
    event Withdrawn(address token, uint256 amount);
    event OwnershipTransferStarted(address to);
    event OwnershipTransferred(address to);

    // ------------------------------------------------------------------ errors
    error NotOwner();
    error NotBot();
    error IsPaused();
    error BadAsset();
    error BadConfig();
    error DriftTooSmall(uint256 driftPpm);
    error NotTowardTarget(uint256 beforePpm, uint256 afterPpm);
    error TradeTooLarge(uint256 quoteValue);
    error DailyLimit(uint256 used);
    error SlippageVsTwap(uint256 out, uint256 floor);
    error BelowMinOut(uint256 out, uint256 minOut);
    error OracleDeviation();
    error OracleStale();
    error Expired();
    error BadCallback();
    error NothingFilled();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier whenNotPaused() {
        if (paused) revert IsPaused();
        _;
    }

    /// @notice Deploys a configured vault, so the deployer needs no owner rights and the owner only funds it.
    constructor(address owner_, address bot_, address quote_, Limits memory limits_, AssetConfig[] memory initialAssets) {
        if (owner_ == address(0) || quote_ == address(0) || initialAssets.length > 4) revert BadConfig();
        owner = owner_;
        bot = bot_;
        quote = quote_;
        quoteDecimals = IERC20(quote_).decimals();
        _setLimits(limits_);
        for (uint256 i; i < initialAssets.length; ++i) {
            AssetConfig memory c = initialAssets[i];
            _assets.push();
            _setAsset(i, c.token, c.pool, c.oracle, c.targetBps);
        }
        emit BotSet(bot_);
    }

    // ================================================================== bot / keeper

    /// @notice Bot rebalance of one asset against the quote token.
    /// @param buyAsset true = spend quote to buy the asset; false = sell the asset for quote.
    /// @param amountIn requested input (quote raw if buying, asset raw if selling). May be partially
    ///        filled when the pool hits the impact limit; checks scale pro rata.
    /// @param minOut bot's minimum output for the full amountIn (the contract adds its own TWAP floor).
    /// @param reasonHash keccak256 of the off-chain decision record (published in the engine log).
    function rebalance(
        uint256 index,
        bool buyAsset,
        uint256 amountIn,
        uint256 minOut,
        uint256 deadline,
        bytes32 reasonHash
    ) external whenNotPaused returns (uint256 amountOut) {
        if (msg.sender != bot) revert NotBot();
        if (block.timestamp > deadline) revert Expired();
        Limits memory l = limits;
        (uint256 wBefore, uint256 tPpm,) = _weightOf(index);
        uint256 drift = _absDiff(wBefore, tPpm);
        if (drift < uint256(l.minDriftBps) * 100) revert DriftTooSmall(drift);
        return _execute(index, buyAsset, amountIn, minOut, reasonHash, l);
    }

    /// @notice Anyone may pull an asset back toward its target once it has drifted past the keeper band.
    ///         Size and direction are computed on-chain from the TWAP price; caps and guards apply.
    function keeperRebalance(uint256 index) external whenNotPaused returns (uint256 amountOut) {
        Limits memory l = limits;
        (uint256 wBefore, uint256 tPpm, uint256 total) = _weightOf(index);
        uint256 drift = _absDiff(wBefore, tPpm);
        if (l.keeperBandBps == 0 || drift < uint256(l.keeperBandBps) * 100) revert DriftTooSmall(drift);
        bool buyAsset = wBefore < tPpm;
        uint256 quoteDelta = total * drift / 1e6;
        if (quoteDelta > l.maxTradeQuote) quoteDelta = l.maxTradeQuote;
        uint256 amountIn;
        if (buyAsset) {
            amountIn = quoteDelta;
        } else {
            uint160 sqrtP = _twapSqrtPrice(index, l.twapWindow);
            amountIn = _quoteToAsset(_assets[index], sqrtP, quoteDelta);
        }
        return _execute(index, buyAsset, amountIn, 0, keccak256("keeper"), l);
    }

    // ================================================================== owner

    function addAsset(address token, address pool, address oracle, uint16 targetBps) external onlyOwner {
        if (_assets.length >= 4) revert BadConfig();
        _assets.push();
        _setAsset(_assets.length - 1, token, pool, oracle, targetBps);
    }

    function setAsset(uint256 index, address token, address pool, address oracle, uint16 targetBps)
        external
        onlyOwner
    {
        if (index >= _assets.length) revert BadAsset();
        _setAsset(index, token, pool, oracle, targetBps);
    }

    function setTargets(uint16[] calldata targetsBps) external onlyOwner {
        if (targetsBps.length != _assets.length) revert BadConfig();
        for (uint256 i; i < targetsBps.length; ++i) {
            _assets[i].targetBps = targetsBps[i];
            Asset memory a = _assets[i];
            emit AssetSet(i, a.token, a.pool, a.oracle, a.targetBps);
        }
        _checkTargetSum();
    }

    function setLimits(Limits calldata l) external onlyOwner {
        _setLimits(l);
    }

    function setBot(address bot_) external onlyOwner {
        bot = bot_;
        emit BotSet(bot_);
    }

    /// @notice Owner or bot can pause; only the owner can unpause.
    function pause() external {
        if (msg.sender != owner && msg.sender != bot) revert NotOwner();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    /// @notice Funds can only ever leave to the owner.
    function withdraw(address token, uint256 amount) external onlyOwner {
        _safeTransfer(token, owner, amount);
        emit Withdrawn(token, amount);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnershipTransferred(msg.sender);
    }

    // ================================================================== views

    function assetCount() external view returns (uint256) {
        return _assets.length;
    }

    function assets(uint256 index) external view returns (Asset memory) {
        return _assets[index];
    }

    /// @notice Portfolio snapshot valued at TWAP. weightsPpm[i] is asset i's share of total value (1e6 = 100%).
    function portfolio()
        external
        view
        returns (uint256 totalQuote, uint256 quoteBalance, uint256[] memory values, uint256[] memory weightsPpm)
    {
        uint256 n = _assets.length;
        values = new uint256[](n);
        weightsPpm = new uint256[](n);
        quoteBalance = IERC20(quote).balanceOf(address(this));
        totalQuote = quoteBalance;
        for (uint256 i; i < n; ++i) {
            values[i] = _assetValue(i, _twapSqrtPrice(i, limits.twapWindow));
            totalQuote += values[i];
        }
        if (totalQuote > 0) {
            for (uint256 i; i < n; ++i) {
                weightsPpm[i] = values[i] * 1e6 / totalQuote;
            }
        }
    }

    function twapSqrtPrice(uint256 index) external view returns (uint160) {
        return _twapSqrtPrice(index, limits.twapWindow);
    }

    // ================================================================== swap callback

    /// @notice Pays the input token of the swap in flight to its pool: once, and never more than requested.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address pool = _activePool;
        if (pool == address(0) || msg.sender != pool) revert BadCallback();
        address tokenIn = _activeTokenIn;
        bool inputIsToken0 = IUniswapV3Pool(pool).token0() == tokenIn;
        int256 owed = inputIsToken0 ? amount0Delta : amount1Delta;
        int256 other = inputIsToken0 ? amount1Delta : amount0Delta;
        if (owed < 0 || other > 0 || uint256(owed) > _activeMaxIn) revert BadCallback();
        _activePool = address(0);
        if (owed > 0) _safeTransfer(tokenIn, pool, uint256(owed));
    }

    // ================================================================== internals

    function _execute(
        uint256 index,
        bool buyAsset,
        uint256 amountIn,
        uint256 minOut,
        bytes32 reasonHash,
        Limits memory l
    ) internal returns (uint256) {
        if (amountIn == 0 || amountIn > type(uint128).max) revert NothingFilled();
        if (_activePool != address(0)) revert BadCallback(); // no trade may start inside another
        Asset memory a = _assets[index];
        Trade memory t;
        t.buyAsset = buyAsset;
        int24 twapTick;
        (twapTick, t.twapSqrt) = _twap(a.pool, l.twapWindow);
        // The other assets' balances and averages do not change during this trade.
        t.others = _otherAssetsValue(index, l.twapWindow);
        t.wBefore = _weightAt(a, t.twapSqrt, t.others);
        (t.actualIn, t.amountOut) = _swap(a, buyAsset, amountIn, twapTick, l.maxImpactTicks);
        // The bot's own minimum, pro rata when the price limit left the order partly filled.
        if (minOut > 0 && t.amountOut * amountIn < minOut * t.actualIn) revert BelowMinOut(t.amountOut, minOut);
        _settle(index, a, t, l, reasonHash);
        return t.amountOut;
    }

    /// @dev Everything checked after the swap. Any failure reverts the swap with it.
    function _settle(uint256 index, Asset memory a, Trade memory t, Limits memory l, bytes32 reasonHash) internal {
        _chargeLimits(t.buyAsset ? t.actualIn : _quoteValue(a, t.twapSqrt, t.actualIn), l);
        // Price guards are one-sided: only a fill worse than the reference is rejected.
        _checkTwapFloor(a, t.buyAsset, t.actualIn, t.amountOut, t.twapSqrt, l.maxSlippageBps);
        if (a.oracle != address(0) && l.maxOracleDevBps > 0) _checkOracle(a, t.buyAsset, t.actualIn, t.amountOut, l);
        uint256 wAfter = _weightAt(a, t.twapSqrt, t.others);
        _checkDirection(t.wBefore, wAfter, uint256(a.targetBps) * 100, l.crossTolBps);
        emit Rebalanced(
            index, t.buyAsset, msg.sender, t.actualIn, t.amountOut, t.wBefore, wAfter, _priceQ96(a, t.twapSqrt), reasonHash
        );
    }

    /// @dev Exact-input swap that stops at the average tick plus or minus maxImpactTicks, so an order
    ///      too large for the pool fills partly instead of at a bad price.
    function _swap(Asset memory a, bool buyAsset, uint256 amountIn, int24 twapTick, uint16 maxImpactTicks)
        internal
        returns (uint256 actualIn, uint256 amountOut)
    {
        // zeroForOne pushes the price (token1 per token0) down.
        bool zeroForOne = buyAsset ? !a.tokenIsToken0 : a.tokenIsToken0;
        int24 limitTick = zeroForOne ? twapTick - int24(uint24(maxImpactTicks)) : twapTick + int24(uint24(maxImpactTicks));
        if (limitTick < TickMath.MIN_TICK) limitTick = TickMath.MIN_TICK;
        if (limitTick > TickMath.MAX_TICK) limitTick = TickMath.MAX_TICK;
        uint160 limit = TickMath.getSqrtRatioAtTick(limitTick);
        if (zeroForOne && limit <= MIN_SQRT_RATIO) limit = MIN_SQRT_RATIO + 1;
        if (!zeroForOne && limit >= MAX_SQRT_RATIO) limit = MAX_SQRT_RATIO - 1;

        address tokenIn = buyAsset ? quote : a.token;
        address tokenOut = buyAsset ? a.token : quote;
        uint256 inBefore = IERC20(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));
        _activePool = a.pool;
        _activeTokenIn = tokenIn;
        _activeMaxIn = amountIn;
        IUniswapV3Pool(a.pool).swap(address(this), zeroForOne, int256(amountIn), limit, "");
        _activePool = address(0);
        actualIn = inBefore - IERC20(tokenIn).balanceOf(address(this));
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        if (actualIn == 0 || amountOut == 0) revert NothingFilled();
    }

    /// @dev Per-trade and per-day caps on the quote value that actually traded.
    function _chargeLimits(uint256 tradeQuote, Limits memory l) internal {
        if (tradeQuote > l.maxTradeQuote) revert TradeTooLarge(tradeQuote);
        uint256 day = block.timestamp / 1 days;
        if (day != currentDay) {
            currentDay = day;
            usedToday = 0;
        }
        usedToday += tradeQuote;
        if (usedToday > l.dailyQuoteLimit) revert DailyLimit(usedToday);
    }

    function _checkTwapFloor(
        Asset memory a,
        bool buyAsset,
        uint256 actualIn,
        uint256 amountOut,
        uint160 twapSqrt,
        uint16 maxSlippageBps
    ) internal pure {
        uint256 fairOut = buyAsset ? _quoteToAsset(a, twapSqrt, actualIn) : _quoteValue(a, twapSqrt, actualIn);
        uint256 floor = fairOut * (10_000 - maxSlippageBps) / 10_000;
        if (amountOut < floor) revert SlippageVsTwap(amountOut, floor);
    }

    /// @dev The trade must end closer to the target, and may pass it by at most crossTolBps.
    function _checkDirection(uint256 wBefore, uint256 wAfter, uint256 targetPpm, uint16 crossTolBps) internal pure {
        if (_absDiff(wAfter, targetPpm) >= _absDiff(wBefore, targetPpm)) revert NotTowardTarget(wBefore, wAfter);
        bool crossed = (wBefore < targetPpm && wAfter > targetPpm) || (wBefore > targetPpm && wAfter < targetPpm);
        if (crossed && _absDiff(wAfter, targetPpm) > uint256(crossTolBps) * 100) revert NotTowardTarget(wBefore, wAfter);
    }

    /// @dev Weight of one asset in parts per million, valued at the given average price.
    function _weightAt(Asset memory a, uint160 twapSqrt, uint256 others) internal view returns (uint256) {
        uint256 value = _quoteValue(a, twapSqrt, IERC20(a.token).balanceOf(address(this)));
        uint256 total = IERC20(quote).balanceOf(address(this)) + value + others;
        return total == 0 ? 0 : value * 1e6 / total;
    }

    /// @dev Quote raw units per asset raw unit, as a Q96 number.
    function _priceQ96(Asset memory a, uint160 sqrtP) internal pure returns (uint256 priceQ96) {
        priceQ96 = FullMath.mulDiv(sqrtP, sqrtP, 1 << 96);
        if (!a.tokenIsToken0) priceQ96 = FullMath.mulDiv(1 << 96, 1 << 96, priceQ96);
    }

    function _checkOracle(Asset memory a, bool buyAsset, uint256 actualIn, uint256 amountOut, Limits memory l)
        internal
        view
    {
        (, int256 answer,, uint256 updatedAt,) = IAggregatorV3(a.oracle).latestRoundData();
        if (answer <= 0) revert OracleStale();
        if (block.timestamp > updatedAt + l.maxOracleAge) revert OracleStale();
        uint8 od = IAggregatorV3(a.oracle).decimals();
        // oracle value in quote raw of `assetAmt`: assetAmt * answer * 10^qd / 10^(td + od)
        if (buyAsset) {
            uint256 fairIn = FullMath.mulDiv(amountOut, uint256(answer) * 10 ** quoteDecimals, 10 ** (uint256(a.tokenDecimals) + od));
            if (actualIn * 10_000 > fairIn * (10_000 + l.maxOracleDevBps)) revert OracleDeviation();
        } else {
            uint256 fairOut = FullMath.mulDiv(actualIn, uint256(answer) * 10 ** quoteDecimals, 10 ** (uint256(a.tokenDecimals) + od));
            if (amountOut * 10_000 < fairOut * (10_000 - l.maxOracleDevBps)) revert OracleDeviation();
        }
    }

    function _weightOf(uint256 index) internal view returns (uint256 wPpm, uint256 targetPpm, uint256 total) {
        if (index >= _assets.length) revert BadAsset();
        uint256 v = _assetValue(index, _twapSqrtPrice(index, limits.twapWindow));
        total = IERC20(quote).balanceOf(address(this)) + v + _otherAssetsValue(index, limits.twapWindow);
        wPpm = total == 0 ? 0 : v * 1e6 / total;
        targetPpm = uint256(_assets[index].targetBps) * 100;
    }

    function _otherAssetsValue(uint256 index, uint32 window) internal view returns (uint256 sum) {
        for (uint256 i; i < _assets.length; ++i) {
            if (i != index) sum += _assetValue(i, _twapSqrtPrice(i, window));
        }
    }

    function _assetValue(uint256 index, uint160 sqrtP) internal view returns (uint256) {
        Asset memory a = _assets[index];
        return _quoteValue(a, sqrtP, IERC20(a.token).balanceOf(address(this)));
    }

    /// @dev quote raw value of `amt` asset raw, using pool sqrt price (token1 per token0, X96)
    function _quoteValue(Asset memory a, uint160 sqrtP, uint256 amt) internal pure returns (uint256) {
        if (amt == 0) return 0;
        if (a.tokenIsToken0) {
            return FullMath.mulDiv(FullMath.mulDiv(amt, sqrtP, 1 << 96), sqrtP, 1 << 96);
        }
        return FullMath.mulDiv(FullMath.mulDiv(amt, 1 << 96, sqrtP), 1 << 96, sqrtP);
    }

    function _quoteToAsset(Asset memory a, uint160 sqrtP, uint256 q) internal pure returns (uint256) {
        if (q == 0) return 0;
        if (a.tokenIsToken0) {
            return FullMath.mulDiv(FullMath.mulDiv(q, 1 << 96, sqrtP), 1 << 96, sqrtP);
        }
        return FullMath.mulDiv(FullMath.mulDiv(q, sqrtP, 1 << 96), sqrtP, 1 << 96);
    }

    function _twapSqrtPrice(uint256 index, uint32 window) internal view returns (uint160 sqrtP) {
        (, sqrtP) = _twap(_assets[index].pool, window);
    }

    function _twap(address pool, uint32 window) internal view returns (int24 tick, uint160 sqrtP) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        ago[1] = 0;
        (int56[] memory cum,) = IUniswapV3Pool(pool).observe(ago);
        int56 delta = cum[1] - cum[0];
        int56 w = int56(uint56(window));
        tick = int24(delta / w);
        if (delta < 0 && (delta % w != 0)) tick--; // round toward negative infinity
        sqrtP = TickMath.getSqrtRatioAtTick(tick);
    }

    function _setAsset(uint256 index, address token, address pool, address oracle, uint16 targetBps) internal {
        if (token == address(0) || pool == address(0) || token == quote) revert BadConfig();
        address t0 = IUniswapV3Pool(pool).token0();
        address t1 = IUniswapV3Pool(pool).token1();
        bool is0 = t0 == token && t1 == quote;
        bool is1 = t1 == token && t0 == quote;
        if (!is0 && !is1) revert BadConfig();
        for (uint256 i; i < _assets.length; ++i) {
            if (i != index && (_assets[i].token == token || _assets[i].pool == pool)) revert BadConfig();
        }
        _assets[index] = Asset({
            token: token,
            pool: pool,
            oracle: oracle,
            targetBps: targetBps,
            tokenIsToken0: is0,
            tokenDecimals: IERC20(token).decimals()
        });
        _checkTargetSum();
        emit AssetSet(index, token, pool, oracle, targetBps);
    }

    function _checkTargetSum() internal view {
        uint256 s;
        for (uint256 i; i < _assets.length; ++i) {
            s += _assets[i].targetBps;
        }
        if (s > 10_000) revert BadConfig();
    }

    function _setLimits(Limits memory l) internal {
        if (
            l.twapWindow < 60 || l.maxSlippageBps > 2_000 || l.maxImpactTicks == 0 || l.maxImpactTicks > 5_000
                || l.minDriftBps == 0 || l.crossTolBps >= l.minDriftBps
                || (l.keeperBandBps != 0 && l.keeperBandBps <= l.minDriftBps) || l.maxOracleDevBps > 2_000
        ) revert BadConfig();
        limits = l;
        emit LimitsSet(l);
    }

    function _absDiff(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        require(ok && (data.length == 0 || abi.decode(data, (bool))), "transfer failed");
    }
}

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IUniswapV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice 512-bit mulDiv (Remco Bloemen), checked for overflow of the result.
library FullMath {
    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) {
                require(denominator > 0);
                assembly {
                    result := div(prod0, denominator)
                }
                return result;
            }
            require(denominator > prod1);
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }
}

/// @notice sqrt(1.0001^tick) * 2^96, same constants as Uniswap V3 TickMath.
library TickMath {
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = 887272;

    function getSqrtRatioAtTick(int24 tick) internal pure returns (uint160 sqrtPriceX96) {
        unchecked {
            uint256 absTick = tick < 0 ? uint256(-int256(tick)) : uint256(int256(tick));
            require(absTick <= uint256(int256(MAX_TICK)), "T");
            uint256 ratio = absTick & 0x1 != 0 ? 0xfffcb933bd6fad37aa2d162d1a594001 : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0) ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0) ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0) ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0) ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0) ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0) ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0) ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0) ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0) ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0) ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0) ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0) ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0) ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0) ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0) ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0) ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0) ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0) ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0) ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;
            if (tick > 0) ratio = type(uint256).max / ratio;
            sqrtPriceX96 = uint160((ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1));
        }
    }
}
