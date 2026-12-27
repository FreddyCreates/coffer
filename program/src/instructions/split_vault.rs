use arrayref::array_refs;

use pinocchio::{account_info::AccountInfo, program_error::ProgramError, ProgramResult};

use super::vault_instructions::verify_vault_signature;

// Ported instruction: upstream (solana-winternitz 0.1) carried
// an 896-byte signature and RECOVERED the public key from it.
// The fixed scheme verifies against the key instead, so the
// data carries the verifying key beside the signature. First
// ported at 0.3.0 (vk 41 ‖ sig 849); re-ported to 0.4.0 on
// 2026-12-23 — the crate changed the scheme's parameters
// (target sum 297 → 388, salt 21 → 25, elements 23 → 32
// bytes), so: vk(50) ‖ sig(1177) ‖ amount(8 LE) ‖ bump(1) =
// 1236 bytes after the discriminator. The signed message
// layout is upstream's — amount ‖ split ‖ refund (72 bytes) —
// and the digest the scheme verifies is sha256 of that
// message (the crate's application-supplied digest, its
// Remark 1). At these sizes a split transaction exceeds the
// legacy 1,232-byte wire limit and rides the v1 format.

pub struct SplitVault {
    verifying_key: [u8; 50],
    signature: [u8; 1177],
    amount: u64,
    bump: [u8; 1],
}

impl SplitVault {
    pub fn deserialize(bytes: &[u8]) -> Result<Self, ProgramError> {
        let data: [u8; 1236] = bytes
            .try_into()
            .map_err(|_| ProgramError::InvalidInstructionData)?;

        let (verifying_key, signature, amount_bytes, bump) = array_refs![&data, 50, 1177, 8, 1];

        Ok(Self {
            verifying_key: *verifying_key,
            signature: *signature,
            amount: u64::from_le_bytes(*amount_bytes),
            bump: *bump,
        })
    }

    pub fn process(&self, accounts: &[AccountInfo]) -> ProgramResult {
        // Assert we have exactly 3 accounts

        let [vault, split, refund] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };

        // Assemble our Split message (upstream layout)

        let mut message = [0u8; 72];

        message[0..8].clone_from_slice(&self.amount.to_le_bytes());

        message[8..40].clone_from_slice(split.key());

        message[40..].clone_from_slice(refund.key());

        let digest = solana_nostd_sha256::hashv(&[&message]);

        // The vault's only authority: the one-time signature

        verify_vault_signature(
            &self.verifying_key,
            &self.signature,
            &digest,
            &self.bump,
            vault.key(),
        )?;

        // Close Vault, send split balance to Split account, refund remainder to Refund account

        *split.try_borrow_mut_lamports()? += self.amount;

        *refund.try_borrow_mut_lamports()? += vault.lamports().saturating_sub(self.amount);

        vault.close()
    }
}
