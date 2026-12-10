# PeopleForce v4 — notes for Claude

## Rules and limitations

- **A second connector, not an upgrade** — Company keys work on v1–v3, Career keys on vacancies, Service-account keys only on `/api/v4/*`, and v4 rejects the others. So `peopleForceV4AccessToken` is a separate session field and `getPeopleForceV4Client` must not fall back to `peopleForceAccessToken`.
- **Different set, not a superset** — no recruitment, leave types, holidays, KB, skills, competencies, KPIs or custom tables (still v2/v3); adds termination dates/reasons, terminated/birthday/anniversary feeds, salaries, lifecycle, reviews, Pulse, compliance, and leave requests/balances (Time off permission on the role, else 403; a role affecting nobody gets an empty list). Leave filters are `starts_on`/`ends_on` = "on or after"; the `to` bound is applied per page here and the hidden rows are named (an emptied page is not "none"). Time off 403s get their own message (`timeOff`), not the generic role hint. UNVERIFIED live: the leave endpoints were documented as Unreleased.
- **Custom directory fields are rendered** (`v4CustomFieldLines`): `fields` is keyed by internal name, each `{name, value}`; the display name is shown, empty values dropped. Never name tenant-specific fields in code or tests.
- **Renamed resources and pagination** — `/api/v4/people` (`/employees` 404s, verified live); `pages`→`total_pages`, `count`→`total_count`, `items`→`per_page` (now the requested size, not the page's row count). Old names read as `undefined`, i.e. a silently missing total.
- **Out-of-population records are omitted from a 200** — counts are floors, empty lists get the role-population note, and a 404 means "does not exist OR outside this role's population".
- **Ungranted fields are absent, not null** — `formatPerson` diffs against the documented field list with `in` and names what was withheld; never render a blank.
- **Writes are additive** — create/update people and org structure only; delete/terminate/activate are not exposed (irreversible). Department/position/job level/location/work type/manager aren't writable in v4, so `personBody` drops them.
- No per-vacancy API restriction in v4 either.
- **Hidden unless `PEOPLEFORCE_V4_ENABLED=true`** (strict `=== 'true'`) — seeded every boot with `isActive` set from that flag (default `false`), filtered by both catalog backends; flipping it is a restart. Seeded, not skipped, so existing connections aren't orphaned (hidden, Copy URL yields `''`); `mcp:peopleforce-v4` stays in `scopeMap.ts`, so they keep working.
- **Salary tools are allowlist-gated** — `listPersonSalaries`/`getPersonSalary` use the same operator allowlist as v3 (see `src/peopleforce/CLAUDE.md`, `src/auth/compensationAccess.ts`). The v4 formatters have no current marker. UNVERIFIED: `getPerson` may carry pay fields when Compensation is granted (see the hint in `src/peopleforce-v4/apiHelpers.ts`); it is not gated.
- **Access rules share v3's logic** (`src/peopleforce/accessRules.ts`, see its CLAUDE.md); v4's policies are `PEOPLEFORCE_V4_TOOL_POLICIES` in `rulesOps.ts` (no REST plane). Differences: a person is placed by the `department` on `/people` — a role that does not grant Department hides everyone under an allowlist; birthdays and the four compliance tools are refused under Hide personal fields (personnel files); objectives follow owner (individual) or department, team/division/location/company ones are hidden; engagement responses follow their department demographic, lifecycle responses their `user_id` (anonymous = hidden). **Under an allowlist every org-structure write and `createPerson` is refused** (a new person cannot be given a department in v4); `updatePerson` needs the person inside. `formatPerson` names rule-stripped fields as such, never as "not granted by the role". UNVERIFIED live.

## Source Files

| File | Contains |
|------|----------|
| `src/peopleforce-v4/server.ts` | v4 tool definitions (service-account key; `PEOPLEFORCE_V4_BASE_URL`, default app.peopleforce.io/api/v4) |
| `src/peopleforce-v4/rulesOps.ts` | v4 tool policies and `runPeopleForceV4Guarded` |
| `src/peopleforce-v4/apiHelpers.ts` | `PeopleForceV4Client` (X-API-KEY) and the formatters that surface role-omitted rows/fields |
