//! [`VtaCrypto`]: the service's keys and DID resolution as the VTI services use them (feature `vta-crypto`).

use serde_json::Value;
use vta_sdk::trust_task_proof::TrustTaskVmResolver;
use vta_sdk::trust_task_sign::{HolderKey, sign_in_place_with, sign_object_for_assertion};
use vti_common::error::AppError;
use vti_common::trust_task::envelope::{EnvelopeRole, seal_envelope};
use vti_oob_server::types::StepProof;

use crate::host::Crypto;

/// Signs with the service's DID key and verifies carried proofs through a DID resolver.
pub struct VtaCrypto {
    service_did: String,
    key: HolderKey,
    resolver: TrustTaskVmResolver,
}

impl VtaCrypto {
    /// Sign as `service_did` with `key` (a key listed under the DID's `assertionMethod` and `authentication`), and verify
    /// through `resolver` (`TrustTaskVmResolver::did_key_only()` resolves no DID that needs the network).
    pub fn new(service_did: &str, key: HolderKey, resolver: TrustTaskVmResolver) -> Self {
        Self {
            service_did: service_did.into(),
            key,
            resolver,
        }
    }
}

#[async_trait::async_trait]
impl Crypto for VtaCrypto {
    async fn sign_step(&self, response: &mut Value, proof: StepProof) -> Result<(), String> {
        seal_envelope(response, &self.service_did, EnvelopeRole::Response).map_err(|e| e.to_string())?;
        match proof {
            StepProof::Attestation => sign_object_for_assertion(response, &self.key)
                .await
                .map_err(|e| e.to_string()),
            // The document's own type decides the purpose: an `auth/oob` response is not an attestation type.
            StepProof::Authentication => {
                let mut doc: trust_tasks_rs::TrustTask<Value> =
                    serde_json::from_value(response.clone()).map_err(|e| e.to_string())?;
                sign_in_place_with(&mut doc, &self.key)
                    .await
                    .map_err(|e| e.to_string())?;
                *response = serde_json::to_value(doc).map_err(|e| e.to_string())?;
                Ok(())
            }
            other => Err(format!("unknown sign-in step proof {other:?}")),
        }
    }

    async fn sign_response(&self, doc: &mut Value) -> Result<(), AppError> {
        let internal = |e: String| AppError::Internal(format!("could not sign a response: {e}"));
        seal_envelope(doc, &self.service_did, EnvelopeRole::Response).map_err(|e| internal(e.to_string()))?;
        let mut typed: trust_tasks_rs::TrustTask<Value> =
            serde_json::from_value(doc.clone()).map_err(|e| internal(e.to_string()))?;
        sign_in_place_with(&mut typed, &self.key)
            .await
            .map_err(|e| internal(e.to_string()))?;
        *doc = serde_json::to_value(typed).map_err(|e| internal(e.to_string()))?;
        Ok(())
    }

    async fn verify_authentication(&self, received: &Value) -> Result<String, AppError> {
        // As the document's `issuer`: `verify_received_proof` returns whoever signed and leaves that comparison to its caller.
        vti_trust_task_server::verify::verify_received_issuer(&self.resolver, received).await
    }

    async fn verify_grant(&self, received: &Value, type_uri: &str) -> Result<String, AppError> {
        vti_trust_task_server::verify::verify_received_approval_proof(&self.resolver, received, type_uri).await
    }
}
