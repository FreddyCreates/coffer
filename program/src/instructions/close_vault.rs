use arrayref::array_refs;

use pinocchio::{account_info::AccountInfo, program_error::ProgramError, ProgramResult};

use super::vault_instructions::verify_vault_signature;

// Ported instruction: vk(50) ‖ sig(1177) ‖ bump(1) = 1228
// bytes after the discriminator (see split_vault.rs for the
// port notes, including the 0.4.0 re-port). The signed
// message is upstream's — the refund public key (32 bytes) —
// and the verified digest is its sha256.

pub struct CloseVault {
    verifying_key: [u8; 50],
    signature: [u8; 1177],
    bump: [u8; 1],
}

impl CloseVault {
    pub fn deserialize(bytes: &[u8]) -> Result<Self, ProgramError> {
        let data: [u8; 1228] = bytes
            .try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?;

        let (verifying_key, signature, bump) = array_refs![&data, 50, 1177, 1];

        Ok(Self {
            verifying_key: *verifying_key,
            signature: *signature,
            bump: *bump,
        })
    }

    pub fn process(&self, accounts: &[AccountInfo]) -> ProgramResult {
        // Assert we have exactly 2 accounts

        let [vault, refund] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };

        let digest = solana_nostd_sha256::hashv(&[refund.key()]);

        verify_vault_signature(
            &self.verifying_key,
            &self.signature,
            &digest,
            &self.bump,
            vault.key(),
        )?;

        // Close Vault and refund balance to Refund account

        *refund.try_borrow_mut_lamports()? += vault.lamports();

        vault.close()
    }
}
