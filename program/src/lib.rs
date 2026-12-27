pub mod instructions;

use instructions::*;


#[cfg(test)]

pub mod tests;


use pinocchio::{

    account_info::AccountInfo, entrypoint, program_error::ProgramError, pubkey::Pubkey,

    ProgramResult,

};


// Coffer's own deployment keypair for this port (generated
// 2026-12-19; the keypair file lives in the house credential
// store, never in this tree). Base58:
// 7MQk5LY8eaVNT8UsAR9nSMQgTygpj7X1K5aMWSGEFWAK

pub const ID: Pubkey = [

    0x5e, 0x60, 0x95, 0x6a, 0xc5, 0xe2, 0x4f, 0xa8, 0x9e, 0x0c, 0xb2, 0xe9, 0x56, 0x1a, 0xd3, 0x0f,

    0x1b, 0xbf, 0x8e, 0xf9, 0x6e, 0xde, 0xc8, 0xdb, 0x6a, 0x87, 0x28, 0x77, 0xc4, 0x49, 0x16, 0x50,

];


entrypoint!(process_instruction);


fn process_instruction(

    _program_id: &Pubkey,

    accounts: &[AccountInfo],

    instruction_data: &[u8],

) -> ProgramResult {

    let (discriminator, data) = instruction_data

        .split_first()

        .ok_or(ProgramError::InvalidInstructionData)?;

    match VaultInstructions::try_from(discriminator)? {

        VaultInstructions::SplitVault => SplitVault::deserialize(data)?.process(accounts),

        VaultInstructions::OpenVault => OpenVault::deserialize(data)?.process(accounts),

        VaultInstructions::CloseVault => CloseVault::deserialize(data)?.process(accounts),

    }

}
