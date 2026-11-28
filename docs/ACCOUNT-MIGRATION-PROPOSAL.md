# Proposal: moving a person's own CAD data into KEVOS CAD (not approved, not built)

Status: proposal only. Nothing here is implemented. It needs the owner's written approval before any code is
written.

## Today

- KEVOS CAD starts with a fresh store. The owner sets it up with `SETUP_KEY`.
- KEVOS CAD has its own accounts: a password, or optionally Google. It has its own OAuth server; the issuer is its own
  address.
- No other product's accounts, password hashes, OAuth registrations or grants, keys, paired computers or history are
  copied. The tool that copied a whole data folder from a Fly server was removed on 27 Nov 2026.
- People make a KEVOS CAD account and pair their computer again. AI apps connect once to the new address.

## The possible future step

A person may want to keep their own CAD history from an earlier server. If ever approved, it would work like this:

1. **Per person and opt in.** The person asks for it while signed in to both services. Nobody moves anyone else's
   data, and the owner cannot move people in bulk.
2. **CAD data only.** It covers the person's own command history and the names of their own computers. It never covers:
   - passwords or password hashes;
   - OAuth clients, grants or tokens;
   - add-in keys, device keys or server keys;
   - company, ERP or billing data;
   - other people's data.
3. **Export, then import.** The earlier server gives the person a signed export file of their own data. KEVOS CAD
   imports it into the person's existing KEVOS CAD account and checks:
   - the signature;
   - that the email is the same and confirmed on both sides;
   - the size limits.
4. **New credentials.** Computers pair again and AI apps connect again. Nothing secret moves.
5. **Logged and reversible.** Each import is recorded, and the person can delete the imported history.

## Not part of this proposal

- any access to another product's production systems from KEVOS CAD;
- any bulk copy of accounts;
- any change to another product's code or infrastructure. An export function on the earlier server would be that
  product's own decision and work.

## Decision needed

The owner chooses one:

- **No migration.** Keep today's fresh-start policy. This is the recommendation.
- **Approve this design.** It is then built as a separate, reviewed change with its own tests.
