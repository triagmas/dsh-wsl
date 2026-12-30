# R3 candidate evidence

**Status: draft.** Results are appended after the final candidate HEAD is frozen; until
then this file is not acceptance evidence. The exact candidate HEAD, commands, exit
codes, test counts, artifact SHA-256 values, NOT_RUN/BLOCKED reasons and the nine-finding
matrix are recorded here and in the PR description after the exact-HEAD runs.

- Base (`main`): `9ff58f1cf2a0f03ea6ff2df6e47f8a91cf0647ea`
- Candidate HEAD: the head commit of the R3 PR (`feat/r3-stabilization`); see the PR.
- Scope: P3-1, P3-2, full R1/R2 regression, native Windows/WSL2/Electron acceptance,
  applicable smoke/packaging, dependency advisory check, security scan.
- Boundaries: Windows work only on F:; no C: writes, live DSH update/stop, real user
  profile or credentials, global settings, paid API/CI, merge, tag or publication.
