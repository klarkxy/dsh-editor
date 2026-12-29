import type { ProjectContextReceiptBundle } from 'dsh-editor-workbench/contracts'

export type ChatOutgoing = {
  text: string
  state: 'sending' | 'accepted' | 'failed'
  afterRows: number
  existingQueueKeys?: ReadonlySet<string>
  projectContextReceipt?: ProjectContextReceiptBundle
}
