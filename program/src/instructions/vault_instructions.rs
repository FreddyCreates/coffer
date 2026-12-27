use pinocchio::program_error::ProgramError;

use solana_winternitz::VerifyingKey;


pub enum VaultInstructions {

    OpenVault,

    SplitVault,

    CloseVault,

}


impl TryFrom<&u8> for VaultInstructions {

    type Error = ProgramError;


    fn try_from(value: &u8) -> Result<Self, ProgramError> {

        match value {

            0 => Ok(Self::OpenVault),

            1 => Ok(Self::SplitVault),

            2 => Ok(Self::CloseVault),

            _ => Err(ProgramError::InvalidInstructionData),

        }

    }

}


/// The vault authorization check, shared by the split and close
/// processors (and exercised directly by the host tests): the
/// PDA must be the one derived from the commitment
/// sha256(verifying key) with this bump under this program, and
/// the one-time signature must verify against the verifying key
/// over the instruction's digest. Either failure is
/// MissingRequiredSignature — the vault has no other authority.

pub fn verify_vault_signature(

    verifying_key_bytes: &[u8],

    signature_bytes: &[u8],

    digest: &[u8; 32],

    bump: &[u8; 1],

    vault_key: &[u8; 32],

) -> Result<(), ProgramError> {

    let commitment = solana_nostd_sha256::hashv(&[verifying_key_bytes]);

    if solana_nostd_sha256::hashv(&[

        commitment.as_ref(),

        bump.as_ref(),

        crate::ID.as_ref(),

        b"ProgramDerivedAddress",

    ])

    .ne(vault_key)

    {

        return Err(ProgramError::MissingRequiredSignature);

    }

    // solana-winternitz 0.4.0 API (2026-12-23 alignment): the
    // 0.3 `Signature` type and `ref_from_bytes` constructors are
    // gone — a VerifyingKey is built by TryFrom over the exact
    // 50-byte slice and verifies against the raw signature
    // bytes (1,177 at the 0.4.0 parameters).

    let verifying_key = VerifyingKey::try_from(verifying_key_bytes)

        .map_err(|_| ProgramError::InvalidInstructionData)?;

    verifying_key

        .verify(digest, signature_bytes)

        .map_err(|_| ProgramError::MissingRequiredSignature)

}
