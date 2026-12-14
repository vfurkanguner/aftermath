/*
 * Aftermath's generic Agent Client Protocol client: any ACP agent behind the `AgentAdapter`
 * contract (`makeAcpAdapter` with an `AcpAgentSpec`). Antigravity is the first such agent.
 */
export * from "./adapter.js";
export * from "./map.js";
export * from "./protocol.js";
export { fakeAcpAgent, type FakeAgent, type FakeAgentOptions, type FakeStep } from "./fake-agent.js";
export { RpcClient, RpcError, type Transport } from "./rpc.js";
