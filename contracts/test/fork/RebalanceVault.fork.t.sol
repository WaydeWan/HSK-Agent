// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RebalanceVault, TickMath} from "../../src/RebalanceVault.sol";
import {TestAssertions, Vm} from "../utils/Vm.sol";

interface IForkErc20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address recipient, uint256 amount) external returns (bool);
}

interface IForkPool {
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
}

/// RebalanceVault against the real HSKSwap pools at a fixed mainnet block.
/// The tests return early when HSK_RPC_URL is unset, like the AgentExecutor fork suite.
contract RebalanceVaultForkTest is TestAssertions {
    uint256 private constant FIXTURE_BLOCK = 30646775;
    uint32 private constant TWAP_WINDOW = 1_800;
    uint16 private constant MAX_IMPACT_TICKS = 150;
    address private constant BOT = address(0xB07);
    address private constant STRANGER = address(0xBAD);
    address private constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address private constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address private constant WETH = 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0;
    address private constant WHSK_POOL = 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC;
    address private constant WETH_POOL = 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16;
    bytes32 private constant REASON_HASH = keccak256("fork");
    bytes32 private constant REBALANCED_TOPIC =
        keccak256("Rebalanced(uint256,bool,address,uint256,uint256,uint256,uint256,uint256,bytes32)");

    struct RebalancedData {
        uint256 amountIn;
        uint256 amountOut;
        uint256 weightBeforePpm;
        uint256 weightAfterPpm;
        uint256 twapPriceQ96;
        bytes32 reasonHash;
    }

    function testForkBotBuysWethTowardTargetAndCannotSellItBack() public {
        if (!_selectFork()) return;
        RebalanceVault vault = _deploy(WETH, WETH_POOL, 200e6);
        _fund(vault, USDT, WHSK_POOL, 1_000e6);

        vm.recordLogs();
        vm.prank(BOT);
        uint256 bought = vault.rebalance(0, true, 100e6, 0, block.timestamp, REASON_HASH);
        RebalancedData memory data = _lastRebalanced(vault);
        assertEq(data.amountIn, 100e6);
        assertEq(data.amountOut, bought);
        assertEq(IForkErc20(WETH).balanceOf(address(vault)), bought);
        assertEq(IForkErc20(USDT).balanceOf(address(vault)), 900e6);
        assertEq(data.weightBeforePpm, 0);
        // 100 USDT less the fee and impact, valued at the average: a little under 10% of the vault.
        assertTrue(data.weightAfterPpm > 97_000 && data.weightAfterPpm < 100_500);
        assertEq(data.reasonHash, REASON_HASH);

        // Still 40 points under its target: selling is away from the target and reverts.
        vm.prank(BOT);
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        vault.rebalance(0, false, bought / 2, 0, block.timestamp, REASON_HASH);
        // A stranger cannot use the bot's entry point.
        vm.prank(STRANGER);
        vm.expectRevert(RebalanceVault.NotBot.selector);
        vault.rebalance(0, true, 100e6, 0, block.timestamp, REASON_HASH);
    }

    function testForkOversizedOrderStopsAtTheImpactLimit() public {
        if (!_selectFork()) return;
        RebalanceVault vault = _deploy(WETH, WETH_POOL, 5_000e6);
        _fund(vault, USDT, WHSK_POOL, 5_000e6);
        int24 twapTick = _twapTick(WETH_POOL);

        // 4,000 USDT would move this pool by well over 1.5%. The swap stops at the limit instead.
        vm.prank(BOT);
        uint256 bought = vault.rebalance(0, true, 4_000e6, 0, block.timestamp, REASON_HASH);
        uint256 spent = 5_000e6 - IForkErc20(USDT).balanceOf(address(vault));
        assertTrue(bought > 0);
        assertTrue(spent > 50e6 && spent < 2_000e6);
        (uint160 sqrtAfter, int24 tickAfter,,,,,) = IForkPool(WETH_POOL).slot0();
        assertTrue(tickAfter <= twapTick + int24(uint24(MAX_IMPACT_TICKS)));
        assertTrue(sqrtAfter <= TickMath.getSqrtRatioAtTick(twapTick + int24(uint24(MAX_IMPACT_TICKS))));
        assertEq(vault.usedToday(), spent);
    }

    function testForkAnyoneRebalancesAnAbandonedVault() public {
        if (!_selectFork()) return;
        RebalanceVault vault = _deploy(WETH, WETH_POOL, 200e6);
        _fund(vault, USDT, WHSK_POOL, 1_000e6);

        // All USDT against a 50% target is past the 10-point keeper band. No bot is involved.
        vm.recordLogs();
        vm.prank(STRANGER);
        uint256 bought = vault.keeperRebalance(0);
        RebalancedData memory data = _lastRebalanced(vault);
        assertEq(data.amountIn, 200e6);
        assertEq(data.amountOut, bought);
        assertEq(data.reasonHash, keccak256("keeper"));
        assertTrue(data.weightAfterPpm > 190_000 && data.weightAfterPpm < 201_000);
        // The tokens stay in the vault and only the owner can take them out.
        assertEq(IForkErc20(WETH).balanceOf(address(vault)), bought);
        vm.prank(STRANGER);
        vm.expectRevert(RebalanceVault.NotOwner.selector);
        vault.withdraw(WETH, bought);
        vault.withdraw(WETH, bought);
        assertEq(IForkErc20(WETH).balanceOf(address(this)), bought);
    }

    function testForkOverweightWhskIsSoldAndTheMinimumDriftHolds() public {
        if (!_selectFork()) return;
        RebalanceVault vault = _deploy(WHSK, WHSK_POOL, 200e6);
        // 100 USDT and 2,000 WHSK: WHSK is well over half of the vault.
        _fund(vault, USDT, WETH_POOL, 100e6);
        _fund(vault, WHSK, WHSK_POOL, 2_000e18);
        (uint256 total,,, uint256[] memory weights) = vault.portfolio();
        assertTrue(total > 100e6 && weights[0] > 510_000);

        vm.prank(BOT);
        vm.expectPartialRevert(RebalanceVault.NotTowardTarget.selector);
        vault.rebalance(0, true, 20e6, 0, block.timestamp, REASON_HASH);
        vm.prank(BOT);
        uint256 received = vault.rebalance(0, false, 100e18, 0, block.timestamp, REASON_HASH);
        assertEq(IForkErc20(USDT).balanceOf(address(vault)), 100e6 + received);
        (,,, uint256[] memory afterWeights) = vault.portfolio();
        assertTrue(afterWeights[0] < weights[0] && afterWeights[0] > 500_000);

        // With the minimum drift raised above the current drift the bot has nothing it may do.
        RebalanceVault.Limits memory limits = _limits(200e6);
        limits.minDriftBps = 5_000;
        limits.keeperBandBps = 6_000;
        vault.setLimits(limits);
        vm.prank(BOT);
        vm.expectPartialRevert(RebalanceVault.DriftTooSmall.selector);
        vault.rebalance(0, false, 100e18, 0, block.timestamp, REASON_HASH);
    }

    function _selectFork() private returns (bool) {
        string memory rpc = vm.envOr("HSK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return false;
        vm.createSelectFork(rpc, FIXTURE_BLOCK);
        return true;
    }

    function _limits(uint128 maxTradeQuote) private pure returns (RebalanceVault.Limits memory) {
        return RebalanceVault.Limits({
            twapWindow: TWAP_WINDOW,
            minDriftBps: 100,
            crossTolBps: 50,
            keeperBandBps: 1_000,
            maxSlippageBps: 150,
            maxImpactTicks: MAX_IMPACT_TICKS,
            maxOracleDevBps: 0,
            maxOracleAge: 1 hours,
            maxTradeQuote: maxTradeQuote,
            dailyQuoteLimit: 10_000e6
        });
    }

    function _deploy(address asset, address pool, uint128 maxTradeQuote) private returns (RebalanceVault vault) {
        RebalanceVault.AssetConfig[] memory assets = new RebalanceVault.AssetConfig[](1);
        assets[0] = RebalanceVault.AssetConfig(asset, pool, address(0), 5_000);
        vault = new RebalanceVault(address(this), BOT, USDT, _limits(maxTradeQuote), assets);
    }

    /// Seeds the vault from a pool's own token balance on this local fork. Each test takes the tokens from a
    /// pool it does not then buy them back from, and a V3 pool's price does not depend on its balance.
    function _fund(RebalanceVault vault, address token, address from, uint256 amount) private {
        uint256 beforeBalance = IForkErc20(token).balanceOf(address(vault));
        assertTrue(IForkErc20(token).balanceOf(from) >= 2 * amount);
        vm.prank(from);
        (bool success, bytes memory result) = token.call(abi.encodeCall(IForkErc20.transfer, (address(vault), amount)));
        assertTrue(success && (result.length == 0 || abi.decode(result, (bool))));
        assertEq(IForkErc20(token).balanceOf(address(vault)), beforeBalance + amount);
    }

    function _twapTick(address pool) private view returns (int24 tick) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = TWAP_WINDOW;
        (int56[] memory cumulatives,) = IForkPool(pool).observe(secondsAgos);
        int56 delta = cumulatives[1] - cumulatives[0];
        int56 period = int56(uint56(TWAP_WINDOW));
        tick = int24(delta / period);
        if (delta < 0 && delta % period != 0) --tick;
    }

    function _lastRebalanced(RebalanceVault vault) private returns (RebalancedData memory) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory entry = logs[i - 1];
            if (entry.emitter != address(vault) || entry.topics[0] != REBALANCED_TOPIC) continue;
            return abi.decode(entry.data, (RebalancedData));
        }
        revert("Rebalanced event missing");
    }
}
