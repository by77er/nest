# Control-host schemas

- `platform-tools.json`: the canonical platform tool catalog (`ToolDef[]`). The control plane loads it as its tool registry; AgentDO sends an agent's entries in `tools_list`, which `nest mcp` serves as `tools/list`.

Message shapes are defined by `nest_protocol::control` / `nest_protocol::model` and pinned by the fixtures in `../../fixtures/control/`. Spec: [docs/interfaces/control-host/](../../../docs/interfaces/control-host/).
