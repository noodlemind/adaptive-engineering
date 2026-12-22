# Tour Schema

This file defines the JSON input for `ae review tour --packet <id> --file - --json`. Pipe the tour JSON on stdin. Do not write the tour JSON to a product file. The command writes source-linked Markdown under the checkout runtime. It does not replace review assembly, verification, or Stop.

Omit `--plan` when the packet already records a plan path. Pass `--plan` only to confirm that binding. A mismatched plan fails.

## Input

```json
{
  "schema": 1,
  "packet": "<64-hex packet id>",
  "purpose": "Return the stored value",
  "before": "The value was missing.",
  "after": "The function returns the stored value.",
  "context": {
    "summary": "The request reads the exported value.",
    "components": [
      { "id": "request", "label": "Request", "role": "changed", "source": { "path": "src/example.js", "line": 1, "symbol": "run" } },
      { "id": "store", "label": "Store", "role": "context", "source": { "path": "src/example.js", "line": 1, "symbol": "run" } }
    ],
    "edges": [
      { "from": "request", "to": "store", "claim": "Reads the stored value", "kind": "observed", "evidence": [{ "path": "src/example.js", "line": 1 }] }
    ]
  },
  "readingOrder": [
    { "step": "Read the exported function.", "component": "request", "code": [{ "path": "src/example.js", "line": 1, "symbol": "run" }] }
  ],
  "verification": [
    { "claim": "The exported function returns the stored value.", "refs": [{ "path": "src/example.js", "line": 1 }] }
  ],
  "risks": [],
  "questions": ["Is the returned value the intended contract?"]
}
```

## Fields

| Field | Rule |
|---|---|
| `schema` | Must be `1` |
| `packet` | Exact prepared packet id |
| `purpose`, `before`, `after` | Bounded nonempty text |
| `context.components` | Unique ids, `changed` or `context` role, at least one changed component. Each changed component must cite a changed product file or a selected product document. Use context for supporting sources |
| `context.edges` | 1–128 entries naming existing component ids, `observed` or `inferred` |
| `readingOrder` | Covers every changed product file still present in the packet, or every selected product document for standalone document reviews. Each entry uses `code`, `tests`, or `test` |
| `verification` | Each entry needs a claim and one or more source refs |
| `risks`, `questions` | Required arrays of bounded text; either array may be empty |

## Source references

A readable text file uses `{ "path": "<repo-relative path>", "line": <n> }` and may add `symbol`. A binary product file uses `{ "path": "<repo-relative path>" }` with no line. Each path must name an existing regular product file inside the workspace, use `/`, and may contain `[]()#<>`. Markdown links percent-encode each path segment.

## Output

Successful JSON includes `packet`, `id`, `markdownPath`, and `persisted`. The Markdown file contains the purpose, before/after behavior, a Mermaid context diagram, reading order, verification evidence, risks, and review questions. Missing `--file` exits 2.
