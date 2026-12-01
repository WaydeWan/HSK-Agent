// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {FullMath, RebalanceVault, TickMath} from "../src/RebalanceVault.sol";
import {MockAggregator, MockERC20} from "./mocks/Mocks.sol";
import {MockVaultPool} from "./mocks/VaultMocks.sol";
import {TestAssertions, Vm} from "./utils/Vm.sol";

abstract contract RebalanceVaultFixture is TestAssertions {
    address internal constant OWNER = address(0xA11CE);
    address internal constant BOT = address(0xB07);
    address internal constant STRANGER = address(0xBAD);
    uint256 internal constant Q96 = 1 << 96;
    // 1.0001^-200311 is 2e-9 raw USDT per raw asset: about 2,000 USDT for one 18-decimal token.
    int24 internal constant TICK = -200311;
    uint256 internal constant MAX_TRADE = 500e6;
    uint256 internal constant DAILY_LIMIT = 2_000e6;
    bytes32 internal constant REASON_HASH = keccak256("weth 40.0% -> target 50.0%, edge +12 bps");
    bytes32 internal constant REBALANCED_TOPIC =
        keccak256("Rebalanced(uint256,bool,address,uint256,uint256,uint256,uint256,uint256,bytes32)");

    struct RebalancedData {
        uint256 amountIn;
        uint256 amountOut;
        uint256 weightBeforePpm;
        uint256 weightAfterPpm;
        uint256 twapPriceQ96;
        bytes32 reasonHash;
    }

    RebalanceVault internal vault;
    MockERC20 internal usdt;
    MockERC20 internal asset;
    MockVaultPool internal pool;

    function setUp() public {
        vm.warp(10 days);
        usdt = new MockERC20(6);
        asset = new MockERC20(18);
        pool = new MockVaultPool(address(asset), address(usdt), TICK);
        usdt.mint(address(pool), 1_000_000e6);
        asset.mint(address(pool), 1_000e18);
        RebalanceVault.AssetConfig[] memory assets = new RebalanceVault.AssetConfig[](1);
        assets[0] = RebalanceVault.AssetConfig(address(asset), address(pool), address(0), 5_000);
        vault = new RebalanceVault(OWNER, BOT, address(usdt), _limits(), assets);
    }

    /// 1 point minimum drift, half a point of overshoot, 10 point keeper band, 1.5% price guards.
    function _limits() internal pure returns (RebalanceVault.Limits memory) {
        return RebalanceVault.Limits({
            twapWindow: 1_800,
            minDriftBps: 100,
            crossTolBps: 50,
            keeperBandBps: 1_000,
            maxSlippageBps: 150,
            maxImpactTicks: 150,
            maxOracleDevBps: 0,
            maxOracleAge: 1 hours,
            maxTradeQuote: uint128(MAX_TRADE),
            dailyQuoteLimit: uint128(DAILY_LIMIT)
        });
    }

    function _setLimits(RebalanceVault.Limits memory limits) internal {
        vm.prank(OWNER);
        vault.setLimits(limits);
    }

    /// Raw asset amount worth `usdtRaw` at the pool's average price.
    function _assetFor(uint256 usdtRaw) internal view returns (uint256) {
        uint160 sqrtP = TickMath.getSqrtRatioAtTick(pool.twapTick());
        return FullMath.mulDiv(FullMath.mulDiv(usdtRaw, Q96, sqrtP), Q96, sqrtP);
    }

    /// Gives the vault `usdtRaw` USDT and `assetValue` USDT worth of the asset.
    function _fund(uint256 usdtRaw, uint256 assetValue) internal {
        usdt.mint(address(vault), usdtRaw);
        asset.mint(address(vault), _assetFor(assetValue));
    }

    function _weight(uint256 index) internal view returns (uint256) {
        (,,, uint256[] memory weights) = vault.portfolio();
        return weights[index];
    }

    function _rebalance(bool buyAsset, uint256 amountIn, uint256 minOut) internal returns (uint256) {
        vm.prank(BOT);
        return vault.rebalance(0, buyAsset, amountIn, minOut, type(uint256).max, REASON_HASH);
    }

    function _lastRebalanced() internal returns (address caller, bool buyAsset, RebalancedData memory data) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory entry = logs[i - 1];
            if (entry.emitter != address(vault) || entry.topics[0] != REBALANCED_TOPIC) continue;
            return (
                address(uint160(uint256(entry.topics[3]))),
                uint256(entry.topics[2]) == 1,
                abi.decode(entry.data, (RebalancedData))
            );
        }
        revert("Rebalanced event missing");
    }
}

contract RebalanceVaultDirectionTest is RebalanceVaultFixture {
    function testBuyTowardTargetReportsWeightsAndReason() public {
        _fund(6_000e6, 4_000e6);
        uint256 before = _weight(0);
        assertTrue(before > 399_990 && before < 400_010);
        uint256 quoted = pool.quote(false, 300e6);
        vm.recordLogs();
        assertEq(_rebalance(true, 300e6, quoted), quoted);
        (address caller, bool buyAsset, RebalancedData memory data) = _lastRebalanced();
        assertEq(caller, BOT);
        assertTrue(buyAsset);
        assertEq(data.amountIn, 300e6);
        assertEq(data.amountOut, quoted);
        assertEq(data.weightBeforePpm, before);
        assertEq(data.weightAfterPpm, _weight(0));
        assertTrue(data.weightAfterPpm > before && data.weightAfterPpm < 500_000);
        assertEq(data.reasonHash, REASON_HASH);
        assertEq(usdt.balanceOf(address(vault)), 5_700e6);
    }

    function testSellTowardTarget() public {
        _fund(4_000e6, 6_000e6);
        uint256 amountIn = _assetFor(300e6);
        uint256 quoted = pool.quote(true, amountIn);
        assertEq(_rebalance(false, amountIn, quoted), quoted);
        assertEq(usdt.balanceOf(address(vault)), 4_000e6 + quoted);
        uint256 afterWeight = _weight(0);
        assertTrue(afterWeight < 600_000 && afterWeight > 500_000);
    }

    function testBotCannotTradeAwayFromTarget() public {
        _fund(6_000e6, 4_000e6);
        uint256 amountIn = _assetFor(100e6);
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        _rebalance(false, amountIn, 0);

        // Overweight: buying more is refused too.
        asset.mint(address(vault), _assetFor(6_000e6));
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        _rebalance(true, 100e6, 0);
    }

    function testOvershootIsLimitedToTheTolerance() public {
        // 48.8%: 1.2 points under. 200 USDT would end 0.8 points over, past the half-point tolerance.
        _fund(5_120e6, 4_880e6);
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        _rebalance(true, 200e6, 0);
        // 150 USDT ends 0.3 points over and is accepted.
        _rebalance(true, 150e6, 0);
        uint256 afterWeight = _weight(0);
        assertTrue(afterWeight > 500_000 && afterWeight < 505_000);
    }

    function testBotNeedsTheMinimumDrift() public {
        _fund(5_050e6, 4_950e6);
        vm.expectPartialRevert(RebalanceVault.DriftTooSmall.selector);
        _rebalance(true, 40e6, 0);
        // Another 60 USDT of imbalance takes the drift past one point.
        usdt.mint(address(vault), 120e6);
        _rebalance(true, 40e6, 0);
    }

    function testWeightsCountEveryAssetAndUsdtAsTokenZero() public {
        // A second, eight-decimal asset whose pool has USDT as token0: about 60,000 USDT per token.
        MockERC20 btc = new MockERC20(8);
        MockVaultPool btcPool = new MockVaultPool(address(usdt), address(btc), -63_973);
        usdt.mint(address(btcPool), 1_000_000e6);
        btc.mint(address(btcPool), 100e8);
        uint16[] memory targets = new uint16[](1);
        targets[0] = 3_000;
        vm.startPrank(OWNER, OWNER);
        vault.setTargets(targets);
        vault.addAsset(address(btc), address(btcPool), address(0), 3_000);
        vm.stopPrank();

        // 4,000 USDT, 2,000 of the first asset (10 points under) and 4,000 of the second (10 points over).
        _fund(4_000e6, 2_000e6);
        uint160 sqrtP = TickMath.getSqrtRatioAtTick(-63_973);
        btc.mint(address(vault), FullMath.mulDiv(FullMath.mulDiv(4_000e6, sqrtP, Q96), sqrtP, Q96));
        (uint256 total, uint256 quoteBalance, uint256[] memory values, uint256[] memory weights) = vault.portfolio();
        assertEq(quoteBalance, 4_000e6);
        assertTrue(total > 9_999e6 && total < 10_001e6);
        assertTrue(values[1] > 3_999e6 && values[1] <= 4_000e6);
        assertTrue(weights[0] > 199_900 && weights[0] < 200_100);
        assertTrue(weights[1] > 399_900 && weights[1] < 400_100);

        // Selling the overweight asset pays USDT in as token0 and lowers its weight.
        uint256 btcIn = btc.balanceOf(address(vault)) / 10;
        uint256 quoted = btcPool.quote(false, btcIn);
        vm.prank(BOT);
        assertEq(vault.rebalance(1, false, btcIn, quoted, type(uint256).max, REASON_HASH), quoted);
        assertTrue(_weight(1) < weights[1]);
        // Buying it is away from its target.
        vm.prank(BOT);
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        vault.rebalance(1, true, 100e6, 0, type(uint256).max, REASON_HASH);
        // The underweight asset can be bought, not sold.
        _rebalance(true, 400e6, 0);
        assertTrue(_weight(0) > weights[0]);
    }
}

contract RebalanceVaultGuardTest is RebalanceVaultFixture {
    function testPerTradeCapDailyLimitAndReset() public {
        _fund(60_000e6, 40_000e6);
        vm.expectPartialRevert(RebalanceVault.TradeTooLarge.selector);
        _rebalance(true, MAX_TRADE + 1, 0);
        for (uint256 i; i < 4; ++i) {
            _rebalance(true, MAX_TRADE, 0);
        }
        assertEq(vault.usedToday(), DAILY_LIMIT);
        vm.expectPartialRevert(RebalanceVault.DailyLimit.selector);
        _rebalance(true, 1e6, 0);
        vm.warp(block.timestamp + 1 days);
        _rebalance(true, 1e6, 0);
        assertEq(vault.currentDay(), block.timestamp / 1 days);
        assertEq(vault.usedToday(), 1e6);
    }

    function testSellsCountTheirUsdtValueTowardTheCaps() public {
        _fund(40_000e6, 60_000e6);
        uint256 tooMuch = _assetFor(MAX_TRADE + 1e6);
        vm.expectPartialRevert(RebalanceVault.TradeTooLarge.selector);
        _rebalance(false, tooMuch, 0);
        _rebalance(false, _assetFor(400e6), 0);
        assertTrue(vault.usedToday() > 399e6 && vault.usedToday() <= 400e6);
    }

    function testTwapFloorRejectsOnlyWorsePrices() public {
        _fund(6_000e6, 4_000e6);
        // Spot 1.3% above the average, inside the impact limit. With the 0.3% fee the buy is 1.6% worse.
        pool.setTicks(TICK, TICK + 130);
        vm.expectPartialRevert(RebalanceVault.SlippageVsTwap.selector);
        _rebalance(true, 300e6, 0);
        // Spot 5% below the average is a better price for a buyer and passes.
        pool.setTicks(TICK, TICK - 500);
        uint256 quoted = pool.quote(false, 300e6);
        assertEq(_rebalance(true, 300e6, 0), quoted);

        // The same on the sell side.
        asset.mint(address(vault), _assetFor(6_000e6));
        uint256 amountIn = _assetFor(300e6);
        pool.setTicks(TICK, TICK - 130);
        vm.expectPartialRevert(RebalanceVault.SlippageVsTwap.selector);
        _rebalance(false, amountIn, 0);
        pool.setTicks(TICK, TICK + 500);
        _rebalance(false, amountIn, 0);
    }

    function testMinimumOutputScalesWithAPartialFill() public {
        _fund(6_000e6, 4_000e6);
        pool.setFillBps(5_000);
        uint256 fullQuote = pool.quote(false, 400e6);
        vm.expectPartialRevert(RebalanceVault.BelowMinOut.selector);
        _rebalance(true, 400e6, fullQuote * 1_001 / 1_000);
        // Half the order filled at the quoted price: the floor for the whole order is met pro rata.
        uint256 out = _rebalance(true, 400e6, fullQuote * 999 / 1_000);
        assertEq(out, pool.quote(false, 200e6));
        assertEq(usdt.balanceOf(address(vault)), 5_800e6);
        assertEq(vault.usedToday(), 200e6);
    }

    function testOracleGuardIsOneSidedAndFailsClosed() public {
        _fund(6_000e6, 4_000e6);
        MockAggregator oracle = new MockAggregator(8);
        // The pool's average price as an eight-decimal USD feed.
        uint160 sqrtP = TickMath.getSqrtRatioAtTick(TICK);
        int256 fair = int256(FullMath.mulDiv(FullMath.mulDiv(1e18, sqrtP, Q96), sqrtP, Q96) * 100);
        vm.prank(OWNER);
        vault.setAsset(0, address(asset), address(pool), address(oracle), 5_000);
        RebalanceVault.Limits memory limits = _limits();
        limits.maxOracleDevBps = 200;
        _setLimits(limits);

        // A buy 0.3% above the feed is inside the 2% allowance.
        oracle.setRound(fair, block.timestamp);
        _rebalance(true, 100e6, 0);
        // The feed says the asset is worth 3% less than the vault would pay.
        oracle.setRound(fair * 97 / 100, block.timestamp);
        vm.expectRevert(RebalanceVault.OracleDeviation.selector);
        _rebalance(true, 100e6, 0);
        // The feed says it is worth 10% more: a good price for the vault, so the trade passes.
        oracle.setRound(fair * 110 / 100, block.timestamp);
        _rebalance(true, 100e6, 0);
        // A stale or empty feed stops the trade.
        oracle.setRound(fair, block.timestamp - 1 hours - 1);
        vm.expectRevert(RebalanceVault.OracleStale.selector);
        _rebalance(true, 100e6, 0);
        oracle.setRound(0, block.timestamp);
        vm.expectRevert(RebalanceVault.OracleStale.selector);
        _rebalance(true, 100e6, 0);
    }

    function testAnyoneCanRebalancePastTheKeeperBand() public {
        // 45%: five points off, inside the ten-point keeper band.
        _fund(5_500e6, 4_500e6);
        vm.prank(STRANGER);
        vm.expectPartialRevert(RebalanceVault.DriftTooSmall.selector);
        vault.keeperRebalance(0);

        // 38%: twelve points off. The contract picks the direction and caps the size.
        usdt.mint(address(vault), 1_842e6);
        vm.recordLogs();
        vm.prank(STRANGER);
        uint256 out = vault.keeperRebalance(0);
        (address caller, bool buyAsset, RebalancedData memory data) = _lastRebalanced();
        assertEq(caller, STRANGER);
        assertTrue(buyAsset);
        assertEq(data.amountIn, MAX_TRADE);
        assertEq(data.amountOut, out);
        assertEq(data.reasonHash, keccak256("keeper"));

        // Overweight by more than the band: the keeper sells.
        asset.mint(address(vault), _assetFor(8_000e6));
        vm.recordLogs();
        vm.prank(STRANGER);
        vault.keeperRebalance(0);
        (, buyAsset, data) = _lastRebalanced();
        assertFalse(buyAsset);
        assertTrue(data.weightAfterPpm < data.weightBeforePpm);

        // A zero band switches the keeper off.
        RebalanceVault.Limits memory limits = _limits();
        limits.keeperBandBps = 0;
        _setLimits(limits);
        vm.prank(STRANGER);
        vm.expectPartialRevert(RebalanceVault.DriftTooSmall.selector);
        vault.keeperRebalance(0);
    }

    function testCallbackPaysOnlyTheActiveSwap() public {
        _fund(6_200e6, 3_800e6);
        vm.expectRevert(RebalanceVault.BadCallback.selector);
        vault.uniswapV3SwapCallback(1, 0, "");
        vm.prank(address(pool));
        vm.expectRevert(RebalanceVault.BadCallback.selector);
        vault.uniswapV3SwapCallback(0, 100e6, "");

        MockVaultPool.CallbackMode[4] memory modes = [
            MockVaultPool.CallbackMode.WrongToken,
            MockVaultPool.CallbackMode.ExcessInput,
            MockVaultPool.CallbackMode.Duplicate,
            MockVaultPool.CallbackMode.Reenter
        ];
        for (uint256 i; i < modes.length; ++i) {
            pool.setCallbackMode(modes[i]);
            vm.prank(STRANGER);
            vm.expectRevert(RebalanceVault.BadCallback.selector);
            vault.keeperRebalance(0);
        }
        assertEq(usdt.balanceOf(address(vault)), 6_200e6);
        pool.setCallbackMode(MockVaultPool.CallbackMode.Normal);
        vm.prank(STRANGER);
        vault.keeperRebalance(0);
    }

    function testRequestChecks() public {
        _fund(6_000e6, 4_000e6);
        vm.prank(BOT);
        vm.expectRevert(RebalanceVault.Expired.selector);
        vault.rebalance(0, true, 100e6, 0, block.timestamp - 1, REASON_HASH);
        vm.prank(BOT);
        vm.expectRevert(RebalanceVault.BadAsset.selector);
        vault.rebalance(1, true, 100e6, 0, type(uint256).max, REASON_HASH);
        vm.expectRevert(RebalanceVault.NothingFilled.selector);
        _rebalance(true, 0, 0);
        pool.setFillBps(0);
        vm.expectRevert(RebalanceVault.NothingFilled.selector);
        _rebalance(true, 100e6, 0);
    }
}

contract RebalanceVaultAdminTest is RebalanceVaultFixture {
    function testRolesAreSeparate() public {
        _fund(6_000e6, 4_000e6);
        vm.expectRevert(RebalanceVault.NotBot.selector);
        vault.rebalance(0, true, 100e6, 0, type(uint256).max, REASON_HASH);
        vm.prank(OWNER);
        vm.expectRevert(RebalanceVault.NotBot.selector);
        vault.rebalance(0, true, 100e6, 0, type(uint256).max, REASON_HASH);

        // The bot can trade and pause. It cannot withdraw, configure or resume.
        vm.startPrank(BOT, BOT);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.withdraw(address(usdt), 1);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.setLimits(_limits());
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.setBot(BOT);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.addAsset(address(asset), address(pool), address(0), 0);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.transferOwnership(BOT);
        vault.pause();
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.unpause();
        vm.expectRevert(RebalanceVault.IsPaused.selector);
        vault.rebalance(0, true, 100e6, 0, type(uint256).max, REASON_HASH);
        vm.stopPrank();
        assertTrue(vault.paused());
        vm.expectRevert(RebalanceVault.IsPaused.selector);
        vault.keeperRebalance(0);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.pause();

        // The owner can withdraw while paused, and the tokens go to the owner.
        vm.startPrank(OWNER, OWNER);
        vault.withdraw(address(usdt), 1_000e6);
        vault.withdraw(address(asset), 1);
        vault.unpause();
        vm.stopPrank();
        assertEq(usdt.balanceOf(OWNER), 1_000e6);
        assertEq(asset.balanceOf(OWNER), 1);
        assertFalse(vault.paused());
        _rebalance(true, 100e6, 0);
    }

    function testOwnershipPassesInTwoSteps() public {
        vm.prank(OWNER);
        vault.transferOwnership(STRANGER);
        assertEq(vault.owner(), OWNER);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.acceptOwnership();
        vm.prank(STRANGER);
        vault.acceptOwnership();
        assertEq(vault.owner(), STRANGER);
        assertEq(vault.pendingOwner(), address(0));
        vm.prank(OWNER);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.setBot(OWNER);
    }

    function testLimitsAreValidated() public {
        RebalanceVault.AssetConfig[] memory none = new RebalanceVault.AssetConfig[](0);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        new RebalanceVault(address(0), BOT, address(usdt), _limits(), none);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        new RebalanceVault(OWNER, BOT, address(usdt), _limits(), new RebalanceVault.AssetConfig[](5));
        // The constructor applies the same asset checks as addAsset.
        RebalanceVault.AssetConfig[] memory twice = new RebalanceVault.AssetConfig[](2);
        twice[0] = RebalanceVault.AssetConfig(address(asset), address(pool), address(0), 5_000);
        twice[1] = twice[0];
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        new RebalanceVault(OWNER, BOT, address(usdt), _limits(), twice);
        RebalanceVault empty = new RebalanceVault(OWNER, BOT, address(usdt), _limits(), none);
        assertEq(empty.assetCount(), 0);
        assertEq(vault.assetCount(), 1);
        assertEq(vault.assets(0).pool, address(pool));
        assertTrue(vault.assets(0).tokenIsToken0);

        RebalanceVault.Limits memory limits = _limits();
        limits.twapWindow = 59;
        _expectBadLimits(limits);
        limits = _limits();
        limits.maxSlippageBps = 2_001;
        _expectBadLimits(limits);
        limits = _limits();
        limits.maxImpactTicks = 0;
        _expectBadLimits(limits);
        limits = _limits();
        limits.minDriftBps = 0;
        _expectBadLimits(limits);
        limits = _limits();
        limits.crossTolBps = limits.minDriftBps;
        _expectBadLimits(limits);
        limits = _limits();
        limits.keeperBandBps = limits.minDriftBps;
        _expectBadLimits(limits);
        limits = _limits();
        limits.maxOracleDevBps = 2_001;
        _expectBadLimits(limits);
    }

    function testAssetsAreValidated() public {
        MockERC20 other = new MockERC20(18);
        MockERC20 third = new MockERC20(18);
        MockVaultPool otherPool = new MockVaultPool(address(other), address(usdt), TICK);
        MockVaultPool noQuotePool = new MockVaultPool(address(other), address(third), TICK);
        vm.startPrank(OWNER, OWNER);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(usdt), address(otherPool), address(0), 1_000);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(other), address(noQuotePool), address(0), 1_000);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(third), address(otherPool), address(0), 1_000);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(asset), address(pool), address(0), 1_000);
        // Targets may not add up to more than 100%.
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(other), address(otherPool), address(0), 5_001);
        vault.addAsset(address(other), address(otherPool), address(0), 5_000);
        assertEq(vault.assetCount(), 2);

        vm.expectRevert(RebalanceVault.BadAsset.selector);
        vault.setAsset(2, address(other), address(otherPool), address(0), 1_000);
        uint16[] memory targets = new uint16[](1);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.setTargets(targets);
        targets = new uint16[](2);
        targets[0] = 6_000;
        targets[1] = 4_001;
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.setTargets(targets);
        targets[1] = 4_000;
        vault.setTargets(targets);
        assertEq(uint256(vault.assets(1).targetBps), 4_000);

        // At most four assets.
        for (uint256 i; i < 2; ++i) {
            MockERC20 extra = new MockERC20(18);
            vault.addAsset(address(extra), address(new MockVaultPool(address(extra), address(usdt), TICK)), address(0), 0);
        }
        MockERC20 fifth = new MockERC20(18);
        MockVaultPool fifthPool = new MockVaultPool(address(fifth), address(usdt), TICK);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.addAsset(address(fifth), address(fifthPool), address(0), 0);
        vm.stopPrank();
    }

    function _expectBadLimits(RebalanceVault.Limits memory limits) private {
        vm.prank(OWNER);
        vm.expectRevert(RebalanceVault.BadConfig.selector);
        vault.setLimits(limits);
    }
}
