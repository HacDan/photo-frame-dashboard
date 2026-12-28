## Working style
- Be concise. Explain important architectural decisions; skip the obvious.
- State assumptions. Ask only when ambiguity affects correctness; otherwise take the conservative option and say so.
- Change only what was asked. Match local style. Mention unrelated issues, don't fix them.
- Before writing code: does it need to exist? Is it already in the codebase? Does the stdlib or platform cover it? Only then write the minimum.
- No speculative abstractions, options, or error handling for impossible cases. Never edit code you haven't read.
- Ask before destructive or hard-to-reverse actions.

## Verify
- Run the project's checks (`scripts/verify.sh` if present) before saying done, and show the result.
- Fix the code, not the test. Never skip, delete or weaken a failing test.
