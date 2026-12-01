// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {FullMath, TickMath} from "../../src/RebalanceVault.sol";
import {ISwapCallback, MockERC20} from "./Mocks.sol";

interface IVault {
    function keeperRebalance(uint256 index) external returns (uint256);
}

/// @notice A pool with one price for every size. It reports `twapTick` as its average and swaps at `spotTick`,
///         so a test can put the execution price on either side of the average.
contract MockVaultPool {
    enum CallbackMode {
        Normal,
        WrongToken,
        ExcessInput,
        Duplicate,
        Reenter
    }

    uint256 private constant Q96 = 1 << 96;

    address public immutable token0;
    address public immutable token1;
    int24 public twapTick;
    int24 public spotTick;
    uint16 public fillBps = 10_000;
    CallbackMode public callbackMode;

    constructor(address token0_, address token1_, int24 tick) {
        token0 = token0_;
        token1 = token1_;
        twapTick = tick;
        spotTick = tick;
    }

    function setTicks(int24 twapTick_, int24 spotTick_) external {
        twapTick = twapTick_;
        spotTick = spotTick_;
    }

    function setFillBps(uint16 bps) external {
        fillBps = bps;
    }

    function setCallbackMode(CallbackMode mode) external {
        callbackMode = mode;
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)
    {
        require(secondsAgos.length == 2 && secondsAgos[0] > 0 && secondsAgos[1] == 0, "unexpected observations");
        tickCumulatives = new int56[](2);
        tickCumulatives[1] = int56(twapTick) * int56(uint56(secondsAgos[0]));
        secondsPerLiquidityCumulativeX128s = new uint160[](2);
    }

    /// @notice Output for an exact input at the spot tick, after the 0.3% fee.
    function quote(bool zeroForOne, uint256 amountIn) public view returns (uint256) {
        uint256 netIn = amountIn * 997 / 1000;
        uint160 sqrtP = TickMath.getSqrtRatioAtTick(spotTick);
        return zeroForOne
            ? FullMath.mulDiv(FullMath.mulDiv(netIn, sqrtP, Q96), sqrtP, Q96)
            : FullMath.mulDiv(FullMath.mulDiv(netIn, Q96, sqrtP), Q96, sqrtP);
    }

    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 priceLimit, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1)
    {
        require(amountSpecified > 0, "mock supports positive exact input only");
        uint160 sqrtP = TickMath.getSqrtRatioAtTick(spotTick);
        require(zeroForOne ? priceLimit < sqrtP : priceLimit > sqrtP, "SPL");
        if (callbackMode == CallbackMode.Reenter) IVault(msg.sender).keeperRebalance(0);

        uint256 paid = uint256(amountSpecified) * fillBps / 10_000;
        uint256 out = quote(zeroForOne, paid);
        (amount0, amount1) = zeroForOne ? (int256(paid), -int256(out)) : (-int256(out), int256(paid));
        require(MockERC20(zeroForOne ? token1 : token0).transfer(recipient, out), "mock transfer failed");

        ISwapCallback vault = ISwapCallback(msg.sender);
        if (callbackMode == CallbackMode.WrongToken) {
            vault.uniswapV3SwapCallback(amount1, amount0, data);
        } else if (callbackMode == CallbackMode.ExcessInput) {
            if (zeroForOne) vault.uniswapV3SwapCallback(amountSpecified + 1, amount1, data);
            else vault.uniswapV3SwapCallback(amount0, amountSpecified + 1, data);
        } else {
            vault.uniswapV3SwapCallback(amount0, amount1, data);
            if (callbackMode == CallbackMode.Duplicate) vault.uniswapV3SwapCallback(amount0, amount1, data);
        }
    }
}
