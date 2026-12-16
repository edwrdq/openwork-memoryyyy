import { defineFeature, everywhere } from "@openwork/features/define"

export default defineFeature({
  label: "Cross-chat memory",
  description: "A file-based long-term memory the agent can read from and write to across chats, shown in Settings > Memory.",
  category: "experience",
  added: "2026-12-16",
  since: "2026-12",
  author: "benjaminshafii",
  docs: "docs/features/memory/README.md",
  deployments: everywhere,
  default: false,
})
