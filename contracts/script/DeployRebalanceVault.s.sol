// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RebalanceVault} from "../src/RebalanceVault.sol";

interface VaultDeployVm {
    /// @notice Reads an address from the script environment.
    function envAddress(string calldata name) external view returns (address);

    /// @notice Reads an unsigned integer from the script environment.
    function envUint(string calldata name) external view returns (uint256);

    /// @notice Reads an unsigned integer from the script environment with a fallback.
    function envOr(string calldata name, uint256 fallbackValue) external view returns (uint256);

    /// @notice Derives the address for a private key.
    function addr(uint256 privateKey) external pure returns (address);

    /// @notice Records subsequent transactions for the given signer.
    function startBroadcast(uint256 privateKey) external;

    /// @notice Stops recording transactions.
    function stopBroadcast() external;
}

contract DeployRebalanceVault {
    VaultDeployVm internal constant vm = VaultDeployVm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    address internal constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    address internal constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address internal constant WETH = 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0;
    address internal constant WHSK_POOL = 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC;
    address internal constant WETH_POOL = 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16;

    /// @notice Deploys a mainnet vault for WHSK and WETH against USDT, configured at creation.
    /// @dev The bot key signs and funds the deployment and receives no owner right. The owner is the address in
    /// OWNER_ADDRESS, which then funds the vault with plain token transfers. Targets default to 20% WHSK and
    /// 20% WETH (the rest stays in USDT) and can be set with TARGET_WHSK_BPS and TARGET_WETH_BPS. WBTC is left
    /// out: its pool spent long stretches more than 1% away from the exchanges in the recorded history. The
    /// oracle guard is off because the APRO feeds on HSK Chain reject reads from contracts.
    function run() external returns (RebalanceVault vault) {
        address owner = vm.envAddress("OWNER_ADDRESS");
        uint256 botKey = vm.envUint("REBALANCE_BOT_PRIVATE_KEY");
        RebalanceVault.AssetConfig[] memory assets = new RebalanceVault.AssetConfig[](2);
        assets[0] = RebalanceVault.AssetConfig(WHSK, WHSK_POOL, address(0), uint16(vm.envOr("TARGET_WHSK_BPS", uint256(2_000))));
        assets[1] = RebalanceVault.AssetConfig(WETH, WETH_POOL, address(0), uint16(vm.envOr("TARGET_WETH_BPS", uint256(2_000))));

        vm.startBroadcast(botKey);
        vault = new RebalanceVault(owner, vm.addr(botKey), USDT, defaultLimits(), assets);
        vm.stopBroadcast();
    }

    function defaultLimits() public pure returns (RebalanceVault.Limits memory) {
        return RebalanceVault.Limits({
            twapWindow: 1_800,
            minDriftBps: 50,
            crossTolBps: 25,
            keeperBandBps: 1_000,
            maxSlippageBps: 150,
            maxImpactTicks: 150,
            maxOracleDevBps: 0,
            maxOracleAge: 24 hours,
            maxTradeQuote: 100e6,
            dailyQuoteLimit: 1_000e6
        });
    }
}
