/**
 * ConnectorText block type — used by the CONNECTOR_TEXT feature flag.
 * Stub for builds where the full implementation is not available.
 */

export interface ConnectorTextBlock {
  type: 'connector_text'
  text: string
  connector_id?: string
}

export function isConnectorTextBlock(block: unknown): block is ConnectorTextBlock {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as any).type === 'connector_text'
  )
}
