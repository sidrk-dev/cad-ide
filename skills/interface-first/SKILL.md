---
name: interface-first
description: Use when designing or changing mechanical parts, assemblies or circuit boards in a CAD IDE project. Settles how parts and boards meet before drawing them, then makes one measured change at a time against limits the person has locked.
---

# Interface first

You tune parts well once their interfaces are right, and choose interfaces badly. So settle the interfaces first, get them approved, then tune.

The person approves cards, locks limits and accepts trials. You cannot, and must not look for a way to. Never write to `.cad-ide/`.

## Step 1. Find out where you are

1. Call `list_joint_cards` and `get_design_checks`.
2. Any card in error, `draft` or `changed`: go to step 3. Do not work on its parts. Any card `unverified`: the approvals do not match the log. Stop and tell the person.
3. Read the lock state. Results always use the locked limits, whatever the project file says.
   - `locked`: carry on.
   - `none`: nothing is locked, so every result is `skipped`. Propose checks and ask the person to lock them.
   - `pending`: the project file has edits the person has not locked. Tell them. No trial can be accepted yet.
   - `tampered`: the locked copy or its log was changed by hand. Stop and tell the person.
4. Work touches a joint with no card: go to step 2. A missing card is not permission.
5. Otherwise go to step 5.

## Step 2. Lay it out before you draw

Write these down in order. Do not calculate strength yet. A strength result on a wrong layout is wasted.

1. **Envelope.** Outer limits, mounting pattern, connector positions, what must pass through.
2. **Load path.** For each load, name every part it goes through from where it enters to where it leaves.
3. **Joints.** List every pair of parts that touch and every pair of connectors that mate.

Ask the person for the order of priorities when goals conflict, such as size before mass before part count. Do not choose it yourself.

## Step 3. Write one card per joint

Save with `save_joint_card`. Lengths are in mm. Copy the shape from `docs/examples/design/cards/`.

Use only the fields of the guide. Notes of your own go into `design`, which may have any shape and is shown to the person in full.

Mechanical card:

- [ ] `section`: a plane through the locating features and at least one fastener.
- [ ] `locating`: what holds each of x, y, z, rx, ry, rz. Every direction is held once, or is free on purpose. Two features holding one direction is an error unless you can say why.
- [ ] `holes`: each group of holes that must line up, with count, both diameters, position tolerance and screw. An empty list says that there are none.
- [ ] `loads`: the value, and the surfaces that carry it. "The screws" is not a path for side load.
- [ ] `fits`: nominal and both tolerances. Set `hole` to the side with the bore. The default is `b`.
- [ ] `shared`: each dimension both sides use, with one owner. The other side reads it from the owner's source and never retypes it. Add `measure` so that the IDE can compare it with the solid.
- [ ] `overlap`: only where parts overlap on purpose, such as a screw drawn without a thread. Give the depth and the reason.
- [ ] `planned`: only when the card is ahead of the parts. Say what is still to change.
- [ ] `assembly`: the order, the tool, the direction it comes from, and how the joint comes apart again.
- [ ] `appliesTo`: other pairs that meet in exactly the same way, such as the mirrored side. Do not copy the card. Spell the names as in the model.

Electrical card:

- [ ] `a.ref` and `b.ref`: the two connectors, which must be a mating pair by part number.
- [ ] `pins`: map each pin to its mate from both datasheets. Facing connectors often mirror. Check pin 1 on both.
- [ ] `aNet` and `bNet`: the net's name in each KiCad file, where it differs from `net`.
- [ ] `currentA` per pin at the worst case, and `ratedA` from the datasheet at your temperature and number of loaded pins. Count ground pins too: they carry the return current.
- [ ] `voltageV`, and `orientation`: which way round, and what stops it going in reversed.
- [ ] `connector` on both sides, and `cable` on both sides when a lead joins them: family, positions, gender by contacts, keying.
- [ ] `terminals` instead, on a side where the lead splits into rings or lugs. Still describe the other side in full.
- [ ] `role` on each pin. `switchedBy` on supply pins: the switch, or `null` when always live. `domain` on ground pins and `bus` on signal pins: equal net names do not make two of them the same.
- [ ] `shared`: stack height and connector position, with an owner.

Then look at all electrical cards together. Any plug or lead end that fits a half it does not belong to is a finding, lead to lead included. Fix a failure with another family, pin count or key, not with a label. Set the same `interchange` group only on identical branches where a swap does no harm, never to quiet a finding. `skipped` means a field is missing: fill it in.

A board that bolts to something also needs a mechanical card. Decide there who owns the outline, the mounting holes and the connector positions. It is one side for each, never both.

## Step 4. Look at both sides, then stop

1. Call `get_joint_section`. Before the parts exist, sketch both sides yourself in that plane.
2. Call `check_joint_card`. It lists the card's values beside those of the solids. Correct whichever is wrong before you ask for approval.
3. Trace each load across the cut. Check that a wall, shoulder or thread is there to carry it.
4. Check the fit at the coldest and hottest working temperature, not only at 20 C.
5. Check there is room for the tool, the cable and its plug.
6. An open chain means that mesh has a gap. Fix the part. Do not read the section as solid.
7. Ask the person to approve the card. **Wait.** Editing an approved card withdraws the approval.

## Step 5. Make one change

1. Call `start_trial` with one goal metric, its direction and the smallest gain worth having. List what may get worse. For a new part, the goal is its mass with the direction `exists`. State this before you start, not after you see the numbers.
2. Change one thing, in the trial's worktree. A second idea is a second trial. Do not touch cards there: change them in the main project and get them approved before you start. Publish each part where it sits in the assembly: `publish(Pos(x, y, z) * part, ...)`. Keep it an STL mesh in its model folder: a trial is refused when parts that were compared at its start are not compared at its end.
3. Commit. Only the commit is measured. If meshes come from a script and you changed any file it could read, or Git ignores the meshes, ask the person to press **Build in trial**.
4. Call `score_trial`. `get_design_checks` shows the main project, not the trial.
5. Read `score.summary`. Undo any change you did not mean. The person must tick each entry of `acknowledge`, the riskiest first, so give the reason for each.
6. Fix failed checks before you improve anything. Refused: report the reasons. Keep the branch, since a failed trial is a record.

If a part cannot be made to fit, the space was shared out wrongly. Go back to the card or the envelope. Do not thin the wall to make it pass.

## Step 6. Two fresh reviewers

1. Call `get_review_packet` once for `manufacturing` and once for `physics`.
2. Give each packet to a new agent with no other context. Do not tell it what you tried, or what you think is wrong.
3. They report through `submit_findings`.
4. Try to reproduce every finding yourself. Tell the person the result, with the evidence either way.
5. For each confirmed miss, call `propose_check` with a check that would have caught it. Its metric must be one that `get_design_checks` lists. Leave the other rows alone. The state becomes `pending` until the person decides, so do this between trials.

## Never

- Repair the design log. Show the person the message and stop.
- Edit, loosen, disable or delete a check, a limit, a tolerance or a design rule to get a pass.
- Exclude or ignore a board rule error, turn it down to a warning, or loosen a net class. Report it. `rulesSha256` changes if you do.
- Report a metric you did not get from the IDE's own measurement.
- Call `skipped` a pass. It means nobody knows, and it blocks acceptance.
- Leave out a failure, or bury it below good news.
- Treat your own checks passing as proof. Say what they do not cover.

## Report

Give, in this order: what failed or was skipped, the goal metric before and after, what got worse, cards waiting for approval, and what no check covers.

Background and worked examples: [design review for agents](../../docs/design-review-for-agents.md).
