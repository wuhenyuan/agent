/**
 * 最小 JSON Schema 校验器——实现已下沉到契约层（packages/contracts/src/jsonschema.ts）：
 * 内核边界（§5.3）与适配器（ModelPort 结构化输出预检）共用同一实现，避免语义漂移。
 * 本文件保留再导出以维持内核包的公共 API 稳定。
 */
export { validateJsonSchema, type SchemaIssue } from "@agent-platform/contracts";
