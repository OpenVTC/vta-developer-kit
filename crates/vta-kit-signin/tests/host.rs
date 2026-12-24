//! The host's answers to `vti-oob-server` that are not a step of the flow.

mod common;

use common::*;

/// VTI-KEY-235: the host answers whether a grant's signer is a key the service armed as an approver's delegate. The
/// kit's service arms none (no starter, console or session key), so no signer is refused on that ground.
#[tokio::test]
async fn no_signer_acts_for_an_approver_on_this_service() {
    use vti_oob_server::OobHost as _;
    let rig = rig(None).await;
    for signer in [ALICE, &did_key(40), &did_key(41)] {
        assert!(!rig.host.acts_for_approver(signer).await.unwrap(), "{signer}");
    }
}
