import { type ConfirmAnswer, confirmOnDesktop } from './confirm'

/** Shows the confirmation dialog with a made-up transaction, so its look can be checked. Nothing is signed. */
export function previewConfirmDialog(): Promise<ConfirmAnswer> {
  return confirmOnDesktop('ethnym: preview of the confirmation dialog', [
    'This is only a preview. Nothing will be signed.',
    '',
    'From: Main',
    '       0x0000000000000000000000000000000000000001',
    'Network: Sepolia (chain 11155111)',
    'Send 0.001 ETH',
    'To: 0x0000000000000000000000000000000000000002',
    'Max network fee: 0.000021 ETH',
  ])
}

export const ANSWER_TEXT: Record<ConfirmAnswer, string> = {
  sign: 'Approved: you clicked Sign, or used Touch ID.',
  deny: 'Refused: you clicked Deny or Cancel (or pressed esc).',
  timeout: 'Nobody answered within 2 minutes.',
}
