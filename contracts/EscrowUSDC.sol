// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";

/// @title EscrowUSDC
/// @notice Holds USDC per-order until released to a vendor, refunded to a
///         buyer, or split by an arbiter after a dispute. This is the
///         on-chain trust layer backing the marketplace's escrow account —
///         the platform backend never custodies buyer funds directly.
contract EscrowUSDC is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE"); // backend service
    bytes32 public constant ARBITER_ROLE  = keccak256("ARBITER_ROLE");  // dispute resolver

    IERC20 public immutable usdc;

    enum Status { NONE, FUNDED, RELEASED, REFUNDED, DISPUTED }

    struct EscrowOrder {
        address buyer;
        address vendor;
        uint256 amount;        // total held (in USDC's 6-decimal units)
        uint256 platformFeeBps; // basis points taken from the released amount
        address feeRecipient;
        Status status;
        uint64  autoReleaseAt; // unix timestamp; anyone can trigger release after this
    }

    mapping(bytes32 => EscrowOrder) public orders; // orderId => order

    event Funded(bytes32 indexed orderId, address indexed buyer, address indexed vendor, uint256 amount, uint64 autoReleaseAt);
    event Released(bytes32 indexed orderId, address indexed vendor, uint256 vendorAmount, uint256 feeAmount);
    event Refunded(bytes32 indexed orderId, address indexed buyer, uint256 amount);
    event Disputed(bytes32 indexed orderId);
    event DisputeResolved(bytes32 indexed orderId, uint256 vendorAmount, uint256 buyerAmount);
    event AutoReleaseUpdated(bytes32 indexed orderId, uint64 newTimestamp);

    constructor(address _usdc, address _admin) {
        usdc = IERC20(_usdc);
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(OPERATOR_ROLE, _admin);
        _grantRole(ARBITER_ROLE, _admin);
    }

    /// @notice Buyer (or the backend on the buyer's behalf, after pulling
    ///         allowance) funds escrow for a given order.
    function fund(
        bytes32 orderId,
        address vendor,
        uint256 amount,
        uint256 platformFeeBps,
        address feeRecipient,
        uint64 autoReleaseAt
    ) external nonReentrant {
        require(orders[orderId].status == Status.NONE, "order already exists");
        require(amount > 0, "zero amount");
        require(platformFeeBps <= 2000, "fee too high"); // cap at 20%

        orders[orderId] = EscrowOrder({
            buyer: msg.sender,
            vendor: vendor,
            amount: amount,
            platformFeeBps: platformFeeBps,
            feeRecipient: feeRecipient,
            status: Status.FUNDED,
            autoReleaseAt: autoReleaseAt
        });

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(orderId, msg.sender, vendor, amount, autoReleaseAt);
    }

    /// @notice Release funds to the vendor. Callable by the operator (backend,
    ///         once buyer confirms delivery) or by anyone after autoReleaseAt.
    function release(bytes32 orderId) external nonReentrant {
        EscrowOrder storage o = orders[orderId];
        require(o.status == Status.FUNDED, "not funded");
        require(
            hasRole(OPERATOR_ROLE, msg.sender) || block.timestamp >= o.autoReleaseAt,
            "not authorized yet"
        );

        o.status = Status.RELEASED;
        uint256 fee = (o.amount * o.platformFeeBps) / 10_000;
        uint256 vendorAmount = o.amount - fee;

        usdc.safeTransfer(o.vendor, vendorAmount);
        if (fee > 0) usdc.safeTransfer(o.feeRecipient, fee);

        emit Released(orderId, o.vendor, vendorAmount, fee);
    }

    /// @notice Refund the buyer in full. Operator-only (e.g. vendor cancels,
    ///         item never ships, or resolved dispute favors buyer).
    function refund(bytes32 orderId) external nonReentrant onlyRole(OPERATOR_ROLE) {
        EscrowOrder storage o = orders[orderId];
        require(o.status == Status.FUNDED || o.status == Status.DISPUTED, "not refundable");

        o.status = Status.REFUNDED;
        usdc.safeTransfer(o.buyer, o.amount);
        emit Refunded(orderId, o.buyer, o.amount);
    }

    /// @notice Either party (via backend) can flag a dispute, freezing
    ///         release/refund until an arbiter resolves it.
    function markDisputed(bytes32 orderId) external onlyRole(OPERATOR_ROLE) {
        EscrowOrder storage o = orders[orderId];
        require(o.status == Status.FUNDED, "not funded");
        o.status = Status.DISPUTED;
        emit Disputed(orderId);
    }

    /// @notice Arbiter resolves a dispute with an arbitrary split.
    function resolveDispute(
        bytes32 orderId,
        uint256 vendorAmount,
        uint256 buyerAmount
    ) external nonReentrant onlyRole(ARBITER_ROLE) {
        EscrowOrder storage o = orders[orderId];
        require(o.status == Status.DISPUTED, "not disputed");
        require(vendorAmount + buyerAmount == o.amount, "split must equal total");

        o.status = Status.RELEASED;
        if (vendorAmount > 0) usdc.safeTransfer(o.vendor, vendorAmount);
        if (buyerAmount > 0) usdc.safeTransfer(o.buyer, buyerAmount);

        emit DisputeResolved(orderId, vendorAmount, buyerAmount);
    }

    /// @notice Operator can extend the auto-release window (e.g. buyer
    ///         reports a delay but hasn't disputed).
    function updateAutoRelease(bytes32 orderId, uint64 newTimestamp) external onlyRole(OPERATOR_ROLE) {
        EscrowOrder storage o = orders[orderId];
        require(o.status == Status.FUNDED, "not funded");
        o.autoReleaseAt = newTimestamp;
        emit AutoReleaseUpdated(orderId, newTimestamp);
    }

    function getOrder(bytes32 orderId) external view returns (EscrowOrder memory) {
        return orders[orderId];
    }
}
