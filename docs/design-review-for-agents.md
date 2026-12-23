# Design review in CAD IDE: a guide for AI agents

This guide covers mechanical parts and circuit boards. It explains why the process looks as it does and how to fill in each file. For the steps alone, use the skill at [`skills/interface-first/SKILL.md`](../skills/interface-first/SKILL.md).

The method follows Grant Gao's account of [redesigning a robot actuator with agents](https://grantgao.net/g1-actuator/). The code is not published, so everything here was built separately.

## 1. What goes wrong without it

Agents left to themselves start with the sums. In Gao's first run they worked on gear strength while the output plate was too small to clamp its bearing and the cable path ran into a wall. The model still passed all the layout checks, because the agents had written those checks.

Two rules follow.

- Settle how parts meet before drawing them. Agents then tune the parts well.
- The person holds the limits. An agent that can move a limit will, sooner or later, pass by moving it.

## 2. Who does what

| | Agent | Person |
|---|---|---|
| Joint card | writes it, asks for approval | approves it |
| Check | proposes a new one | locks the limits |
| Trial | starts it, makes the change, asks for a score | accepts or rejects it |
| Finding | reviewers submit it, the lead reproduces it | marks it reproduced or dismissed |

There is no MCP tool for the right-hand column, and none that sets up build123d or allows a project's own Python. The server also refuses these requests from other web pages. It cannot tell the person's click from a program on the same computer that calls it directly, so this is a rule you keep and not a wall. Every decision goes into the log with the name the person set in the Design tab, or the name Git puts on their commits. If you find a way to do one of those things, do not use it. Tell the person it exists.

`trigger_build` runs the build command that the main project has configured. It does not build inside a trial.

Git can be told by a project to start programs: filters, hooks, a file monitor, a merge driver. The IDE does not let it. If a trial needs one of them, the IDE refuses and names the setting.

## 3. Files

| Path | Content | Who writes it |
|---|---|---|
| `design/cards/<id>.json` | one joint card; the file name is the card's `id` | agent or person |
| `design/checks.json` | proposed checks | agent or person |
| `.cad-ide/design/` | approvals, locked limits, log | the IDE only |

Commit `.cad-ide/design/` only if everybody who gets the project may read the log. It holds each decision, its time and the person's name.

[`docs/examples/design/`](examples/design/checks.json) is a complete invented `design/` folder. Copy it to start.

A card holds only the fields described below. Any other field is refused at every level, because the person approves the whole file and has to see all of it. Put anything else in `design`, a free field of any shape: earlier choices, sources, open questions. It is shown in full with the card, the approval covers it, and reviewers do not get it. Characters that cannot be seen are refused too.

A card file with broken JSON blocks acceptance of every part, because the IDE cannot tell which parts it covers. Deleting an approved card does not free its parts either.

A card is in one of these states. Only `approved` lets its parts be accepted.

| State | Meaning |
|---|---|
| `draft` | nobody has approved it |
| `approved` | the person approved exactly this content |
| `changed` | somebody edited it after approval |
| `unverified` | the approval file and the design log disagree, or one of them is damaged |

The IDE writes each approval and withdrawal to the log as well as to the approval file. If the two disagree about one card, every card reads `unverified`, because somebody changed the state by hand or the IDE stopped halfway. The person looks at the cards named in the message, then approves or withdraws each one again.

If the IDE stopped while it was writing the log, the log has one line that its head record does not know. Everything stays blocked. The IDE shows the person that line, and the person can accept it. The repair goes into the log too. Accepting an approval or a lock this way does not make it count by itself, so the person then approves or locks again. Any other fault in the log cannot be repaired. The person has to look into it.

## 4. Order of work

1. **Envelope.** The outside limits, the mounting pattern, and everything that must pass through.
2. **Load path.** Follow each force, current and heat flow from where it enters to where it leaves. Name each part on the way.
3. **Joints.** List every pair that touches or plugs together.
4. **Cards.** One for each joint, showing both sides. Wait for approval.
5. **Parts.** Draw them to the cards, each where it sits in the assembly.
6. **Checks.** Measure against the locked limits, then improve one thing at a time.

**Placing a part.** All parts of a model share one frame, and nothing moves them after they are built. A new build123d script draws its part at the origin, so publish it where it belongs:

```python
from build123d import Pos, Rot

publish(Pos(0, 0, THICKNESS + 1) * part, "lid", OUT, material=MATERIAL)
```

`Pos(x, y, z)` moves in mm. `Rot(x, y, z)` turns in degrees; in `Pos(...) * Rot(...) * part` the turn comes first. For a sheet part, keep `sheet=body.sheet` and `params=params` as they are. The flat pattern does not depend on where the part sits.

When a part will not work, look one step up before changing the part. A wall that has to be 0.4 mm thick usually means someone gave its neighbour too much room. That is a card problem. Go back to the card, say why, and get it approved again.

## 5. Mechanical cards

Worked example: [`housing-output-cap.json`](examples/design/cards/housing-output-cap.json).

**Section.** Choose the plane that shows the locating features, a fastener and the load path in one view. For a round joint, a plane containing the axis does this. Coordinates are mm in the model frame that both parts share. The IDE cuts both real meshes there. In the drawing, up is model +Z, or +Y when the plane is horizontal, and you look against the normal.

**Locating.** A rigid part can move six ways: along x, y and z, and turning about each (rx, ry, rz). Say what stops each one. The example's spigot holds x and y, the rim holds z, rx and ry, and a dowel holds rz. Two mistakes are common:

- A direction nobody holds. A plate with only clearance holes is centred by luck.
- A direction held twice. A spigot and two tight dowels fight each other, and the last one will not go in.

**Holes that must line up.** List them in `holes`. The IDE finds the holes in both solids and compares them, so no modelled screws are needed:

```json
"holes": [
  { "name": "M4 cap screws", "count": 4, "aDiameterMm": 3.3, "bDiameterMm": 4.5, "positionTolMm": 0.2,
    "screwMm": 4, "screwInto": "a", "heads": [{ "side": "b", "diameterMm": 7, "heightMm": 4 }] }
]
```

`positionTolMm` is how far apart two axes may be. `diameterTolMm` is 0.05 when left out. With `screwMm` the IDE checks that the screw passes through both parts; `screwInto` names the side with the thread, if there is one. `heads` asks for room for a head or nut. That looks only at the two parts of the card, so a third part in the way is not found here. Write `"holes": []` when none have to line up. A card without the field says on screen that nobody checked.

**Loads.** Give the number and the surfaces it passes through. A side load belongs on a spigot or a dowel. Screws clamp.

**Fits.** `aTolMm` and `bTolMm` are `[low, high]` offsets from `nominalMm`. `hole` names the side with the bore. It is `b` when left out.

```
smallest clearance = lowest hole - highest shaft
largest clearance  = highest hole - lowest shaft
```

The example spigot is 40 mm with -0.025 to -0.009, in a bore with 0 to +0.025. The clearance is 0.009 to 0.050 mm. A negative value is interference, and the assembly steps must then say how the parts are pressed.

Repeat the sum at the coldest and hottest working temperature. Each diameter grows by `expansion x diameter x temperature change`. An aluminium housing (23e-6 per C) around a steel ring (12e-6 per C) at 40 mm opens by 11e-6 x 40 x 60 = 0.026 mm over a 60 C rise. That is more than the whole tolerance of the bore. A fit passes only if it passes at every temperature.

**Card and model.** `check_joint_card` puts the card's values beside those of the solids. The person sees the same table before approving. To have a dimension measured, add `measure` to an entry of `fits` or `shared`:

| `kind` | Other fields | What it measures |
|---|---|---|
| `diameter` | `at` | the round surface at that point; in `shared` also give `side` |
| `gap` | `from`, `toward` | the free length between the two parts along a line |
| `distance` | `side`, `from`, `toward` | from the point to the first surface of that side |
| `thickness` | `side`, `from`, `toward` | between the first two surfaces of that side |

Points are in mm in the model frame, and `toward` is a direction. A shared dimension may differ by `tolMm`, or by 0.05 mm when that is left out. A fit may be 0.02 mm outside its tolerances.

| Result | When |
|---|---|
| pass | the values agree |
| fail | they do not, in `holes` or in something with a `measure` |
| warn | a fit without a `measure` does not agree. The IDE looked for a bore and shaft of that size and may have found the wrong ones |
| open | it was not measured, and the row says why |

A fail blocks each trial that changes one of the card's parts. When the card is ahead of the parts on purpose, say so in `planned`, for example `"planned": "The rim gets wider in the next trial"`. The fails are then listed as planned, and the person ticks them. Remove `planned` once the parts have caught up.

**Overlaps that are meant.** A screw drawn without its thread, or a press fit, overlaps the other part. Allow it on the card, with a limit: `"overlap": { "maxDepthMm": 0.4, "why": "The screw is drawn without its thread" }`. Depth is how far one surface lies inside the other part, so an M4 screw in a 3.3 mm hole is 0.35 mm deep. It counts only on an approved card, and only while the whole overlap stays within the limit.

**Assembly.** Write the order, the tool and the direction it comes from. Then write how to take the joint apart. If a screw head ends up behind another part, this is where you notice.

**The same joint more than once.** When other parts meet in exactly the same way, such as the right side of a mirrored machine, list them in `appliesTo` instead of copying the card:

```json
"appliesTo": [
  { "a": "output-cap-right", "b": "gear-housing-right", "mirror": "y" }
]
```

`mirror: "y"` flips y, so the section plane is mirrored about y = 0 of the model. `x` and `z` work the same way, and `null` uses the plane as it is. If the machine's mid-plane is somewhere else, or the copy is moved and not mirrored, give that pair its own `section`.

One approval covers the whole list, so the person sees every pair before approving. Changing the list withdraws the approval. Each part on it is blocked until then. Use it only when fits, loads and assembly are the same on every pair. If one side differs, for example in screw access, it needs its own card.

Spell part names as in the model. The IDE reports a name that the model does not have, because a misspelt part is not protected. Such a card blocks only trials that change its other parts. A board counts as present when its KiCad file is in the project. For anything else that will never be in the model, such as a bought motor, ask the person to list the name in `cad-ide.json`: `"design": { "notInModel": ["motor"] }`.

Boards need one card for each pair of connectors, even on mirrored sides, because their nets and buses differ. An electrical card with `appliesTo` reads as `skipped` in the wrong-mate comparison.

## 6. Electrical cards

Worked examples: [`controller-sensor.json`](examples/design/cards/controller-sensor.json) for two boards that plug together, and [`heater-feed.json`](examples/design/cards/heater-feed.json) for a lead between two devices.

**The pair.** Both references, and part numbers that the maker lists as mates. Equal pitch and pin count do not make two connectors mate.

**Pins.** Take pin numbers from both datasheets, never from the schematic symbol alone. When two boards face each other, rows often swap or mirror, as in the example, where pin 1 meets pin 2. Hold the two drawings face to face and check pin 1 and one far corner. The IDE refuses a pin used twice.

When both boards are in the project, the IDE compares the pin map with the nets in the KiCad files. It finds the board by the name of its file (`part`) and the connector by `ref`. A net on the board may carry another name than on the card. Give it in `aNet` or `bNet` of that pin, as in `"net": "HEAT+", "aNet": "/out/HEATER_P"`. A mismatch blocks a trial that changes one of the boards. What could not be compared is named, and the person ticks it.

**Current.** Give each pin its own worst-case share. Parallel pins do not share evenly, so leave margin. The rating often falls as more pins carry current and as the air gets warmer, so read that curve and enter the lowered value in `ratedA`. Ground carries the sum of the returns: in the example, 0.3 A of supply and two 0.01 A signals give 0.32 A.

**Orientation.** Which side each connector is on, which way pin 1 points, and what physically stops reversed or offset mating. If nothing stops it, say what a reversed plug would do.

**Wrong mates.** Every card can be right on its own while a plug from one fits a connector from another. The easy case to miss is two leads. A live supply lead ends in a socket, a load lead ends in a plug of the same series, and joining them skips the switch in between. No board connector has to be alike for that. So describe every half:

| Field | Where | Content |
|---|---|---|
| `connector` | `a` and `b` | the half on the board or device: `family`, `positions`, `gender`, `keying` |
| `cable` | `a` and `b` | the lead end that plugs into it, same four fields. Leave both out when the two sides plug together directly |
| `role` | each pin | `supply`, `ground`, `signal` or `nc` |
| `switchedBy` | each supply pin | the switch that turns it off, or `null` when it is always live |
| `domain` | each ground pin | which ground it is, such as `logic` or `pack-negative` |
| `bus` | each signal pin | which bus or link it belongs to, such as `left arm CAN` |
| `terminals` | `a` or `b` | instead of `connector` and `cable`, when the lead splits into separate terminals |
| `voltageV` | a supply pin | only when it differs from the card's `voltageV` |
| `function` | a signal pin | what it does, when the net name carries a branch name, such as `BUS_H` for `LEFT_BUS_H` |
| `interchange` | the card | a group name, for branches that may be swapped |

`gender` goes by the contacts, not the shell. `socket` has female contacts. `plug` and `pin-header` have male ones. Use one `family` name for both halves of a series. Write `none` for `keying` when nothing stops a wrong plug; an unkeyed half counts as fitting a keyed one. List every position, with role `nc` for the empty ones.

The IDE then compares every two halves that fit but do not belong together:

| Result | Severity |
|---|---|
| supply meets ground | fail |
| supply meets a pin for another voltage, or a signal | fail |
| always live supply meets a switched one | fail |
| two grounds from different domains meet | fail |
| signals meet the wrong pins or another bus, or ratings differ | warn |
| the supplies match but have different switches | warn, unless both cards share an `interchange` group |
| two terminals on one side are alike and carry different nets | warn |
| every pin matches, but no shared `interchange` group says so | warn |
| a pin meets an unconnected one | info |

Equal names prove nothing across cards. `CAN_H` on two cards may be two buses, so without `bus` on both the result is `skipped`. Grounds work the same way. If two ground pins meet and either has no `domain`, the result is `skipped`, even when both are named `GND`, because an isolated ground often has that name too.

Missing fields give `skipped`, with the card and field named. To fix a failure, change the family, the pin count or the keying so that the wrong plug does not go in. A label is not a fix. Use `interchange` only for branches where swapping really does no harm: each switch then turns off the other load. The group never excuses joined grounds, a bypassed switch, another voltage or another bus.

When a lead splits, describe the split side like this and keep `connector` and `cable` on the other side, which is then compared in full:

```json
"terminals": [
  { "pins": ["1"], "kind": "ring", "size": "M5" },
  { "pins": ["2"], "kind": "ring", "size": "M8" }
]
```

Name every pin of that side once. The IDE compares these terminals only with each other, and the result says so in `notes`. Check by hand what else they could be bolted to.

The check does not see a plug forced in backwards or one pin over or series that fit each other under different names. Check those by hand.

**Adding this to existing cards.** Old cards stay valid, and read as `skipped` until you do this:

1. On each electrical card, add `connector` to `a` and `b`. Take gender and keying from the part numbers.
2. If a lead joins them, add `cable` to both sides. For a side that splits, use `terminals` instead. If the card is then refused because two halves do not mate, the card or the part number is wrong.
3. Add `role` to each pin, `switchedBy` to each supply pin, `domain` to each ground pin and `bus` to each signal pin. Add `nc` pins until the list matches `positions`.
4. Fix what the comparison finds. Add `interchange` last, only for the warnings that are left.
5. Ask the person to approve the cards again. Any edit withdraws an approval.

**Boards are parts too.** A board screwed into a housing needs a mechanical card with the board as one side. Its section goes through a mounting hole and the tallest component. Include board thickness tolerance, and check copper and parts near screw heads.

## 7. Who owns a shared dimension

Every dimension that both sides use has one owner. The other side reads it from the owner's source file. Two typed copies will disagree one day, and each part will look right alone.

List these in the card's `shared` field, with `owner` set to `a` or `b`. Give ownership to the side that is harder to change.

| Shared item | Usual owner |
|---|---|
| Bore, screw circle, mounting face | the part that is bought or already made |
| Board outline and mounting holes | the housing when space is tight, otherwise the board |
| Connector position | the board carrying the fixed or panel-facing connector |
| Stack height | the connector pair, through the board that chooses it |

Outline and holes can have different owners. One feature cannot. When the owner changes a value, the card changes, its approval lapses, and the person looks at both sides again.

## 8. Checks

A check is a metric, a comparison, a limit, a unit and a reason:

```json
{ "id": "cap-mass", "metric": "output-cap.massG", "op": "<=", "limit": 45, "unit": "g", "why": "The arm's mass budget gives the cap 45 g" }
```

The metric must be one from this table. `get_design_checks` with `metrics: true` lists the ones your project has now, with their values. A check on any other name is `skipped`, and `skipped` blocks acceptance.

| Metric | Unit | What it is |
|---|---|---|
| `<part>.volumeMm3` | mm3 | volume of the mesh, less closed cavities |
| `<part>.massG` | g | that volume times the density of the part's material, which must be set |
| `<part>.cavities` | count | closed spaces inside the part. Real ones are possible, but a cutter cannot make them |
| `<part>.sizeXMm`, `sizeYMm`, `sizeZMm` | mm | outside size along the model axes |
| `<part>.openEdges` | count | edges where the mesh has a gap |
| `<part>.sheetFailures`, `sheetWarnings` | count | findings against the shop rules for sheet metal |
| `geometry.interferences` | count | pairs of parts that overlap, in every mesh model of the project, less those that an approved card allows. The pairs are named with their depth |
| `geometry.minClearanceMm` | mm | smallest gap between two parts; measured only when a check or goal uses it |
| `joint.<id>.torqueNm`, `torqueMarginNm` | Nm | gravity load at the home pose, and the joint's limit less that load |
| `joint.<id>.forceN`, `forceMarginN` | N | the same for a sliding joint |
| `card.<id>.minClearanceMm`, `maxClearanceMm` | mm | least and most clearance over all fits on the card, at one temperature |
| `card.<id>.gapMm`, `largestGapMm` | mm | the real gap between the two parts in the model, least and largest over all pairs of the card |
| `card.<id>.overlaps` | count | pairs of the card whose meshes run into each other deeper than the card allows |
| `cards.matingFailures`, `matingWarnings` | count | plugs that fit the wrong socket |
| `board.<file>.drcErrors`, `unconnected`, `parity`, `ercErrors`, `warnings`, `exclusions`, `ignoredRules` | count | from `kicad-cli`, run only when a check or goal uses them |
| `board.<file>.rulesSha256`, `sha256` | sha256 | fingerprints of the rule settings and of the board file |

A value that cannot be measured is empty and comes with a reason. A joint without a limit has no margin, a part without a material has no mass, and nothing in a model is compared while one of its files cannot be read. A mesh that is open, overlaps itself or has a separate shell that is inside out has no volume and no mass, and neither has one with more than 1,000,000 triangles, because the IDE does not search it for crossings. A flat pattern or STEP file that does not match the mesh is not judged.

**Sheet metal.** The flat pattern is compared with the solid: outline, hole diameters and hole centres, for flat and bent parts. The verdict has three answers: fail, pass, and **Check with the shop** when only warnings are left. The last one is not ready to cut. `"sheet": { "warningsBlock": true }` in `cad-ide.json` makes each warning a fail; that is the person's choice.

**The lock.** Results always use the locked limits, never the ones in `design/checks.json`. Editing a limit there changes no result. It only shows up as a difference.

| State | Meaning | Results | Can a trial be accepted? |
|---|---|---|---|
| `none` | nobody has locked any checks yet | all `skipped` | no |
| `locked` | the project file matches the locked copy | judged by the locked limits | yes |
| `pending` | the project file proposes edits, or cannot be read | still judged by the locked limits | no, until the person locks or drops the edits |
| `tampered` | the locked copy or its log was changed outside the IDE | all `skipped` | no |

Add a new row if you think a check is missing. That makes the state `pending`, so do it between trials and tell the person. If you think a limit is wrong, leave it, and give the person your evidence.

**Boards.** An error count can drop because the board got better or because its rules got weaker. Three more checks tell these apart:

- `exclusions` counts the errors somebody marked as accepted.
- `ignoredRules` counts the rules that are switched off. Do not limit it to 0. A new KiCad 10 project already ignores 9, 5 in DRC and 4 in ERC. Read your own board's count, look at which rules they are, and use that number.
- `rulesSha256` is a hash of the rule settings and custom rules. It catches what the counts miss: an error turned down to a warning, a smaller clearance in a net class, one rule switched off while another is switched on.

The hash in the example is invented and will fail on any real board. To get yours, have the person agree the rules first. Then copy the value the IDE reports for `board.<name>.rulesSha256` into the check, before the person locks it. Its unit is `sha256` and it accepts only `==`. When the rules must change, propose the new hash with the reason.

## 9. Trials

One trial is one change with one goal, on its own branch and worktree.

1. Start with a clean project. A trial does not start over uncommitted work.
2. State the goal metric, the direction, the smallest gain that counts, and what may get worse. For a part that does not exist yet, use its mass with the direction `exists` and no gain: `{ "metric": "bracket.massG", "direction": "exists" }`. The goal is met when the part has a mass and passes every locked check, so propose its limits first.
3. Leave the cards alone. A trial uses its own copy of the cards and the main project's approvals, so a card you edit, add or delete there blocks its parts. If the joint has to change, stop, change the card in the main project, get it approved, and start a new trial.
4. Make the change in the trial's worktree and commit it. Only the commit counts: the IDE measures a clean copy of it, never the folder. `cad-ide.json` and `.gitattributes` are off limits there. The model that is measured was fixed when the trial started, so a new model folder does not count.
5. Meshes that come from a script or a build command have to be built by the IDE whenever a possible input changed. That is every tracked file except cards, checks, documents and pictures: text, STEP, STL, DXF and SVG files count. A mesh that Git ignores always needs it. Until then its values are empty, and the reason names the file. Ask the person to press **Build in trial**. The score follows by itself. If the built files are tracked by Git, commit them and score once more.
6. Ask for a score. Acceptance needs all of these: the goal is met, nothing that passed now fails or is skipped, nothing that failed before got worse, the cards of the touched parts are approved, and the locked checks are intact.
7. The person accepts or rejects. A rejected branch stays, so nobody tries the same idea blind.

The score has a `summary` that lists every file with different content. A part is called unchanged only when that is proven: both surfaces are compared over their whole area, in both directions, and are nowhere more than 0.02 mm apart. If only the facets on the curves differ, by up to 0.25 mm, it says "other triangles". Anything else is described in shop terms: size, holes with diameter and place, or the largest deviation and where it is.

The person ticks the entries of `acknowledge`, which come in this order:

1. deleted parts and boards
2. holes or pins that changed in an approved joint, then other changed holes
3. other changes to a part of an approved joint
4. new or deeper overlaps
5. new parts in a model folder of their own, which are not compared with the main model
6. parts that could not be compared
7. boards: outline, mounting holes, connector places, nets on connector pins, rules, exclusions. A trial that weakens the rules cannot meet a board goal that way
8. pin maps that could not be compared
9. materials
10. holes that only got longer or shorter
11. other shapes, new parts, moved parts, and coarser or finer meshes. Those that are alike share one tick with a list

A part keeps its place among the parts it is compared with. Every pair that was compared when the trial started must still be compared at the end, or the trial is refused and the pair is named. So do not move a part to another model folder, give it another format than STL, or split a model in a trial. A pair belongs to its model folder: a copy of the same names in another folder, for example turned for printing, does not stand in for it. A part that has copies is therefore deleted or renamed in all its folders within the same trial. To change one folder only, make the change in the main project and start a new trial. If two folders hold both parts of a card and the files differ, the card is not measured, because nobody can tell which folder is the assembly. The same holds for each answer of a card: a hole pattern or fit that was measured at the start and cannot be found now is a refusal. An overlap count that only fell because a part was deleted does not meet a goal.

A re-export that is proven the same needs no tick. Tell the person why you made each change on the list. If you did not mean one, undo it and score again.

**After the merge.** Built files that Git ignores are still the old ones. The Design tab has one button that builds them all. The IDE compares that build with what the trial made and warns when it differs, because a script may depend on the folder it runs in, the date or a file outside the project.

Use the person's order of priorities when two goals conflict. Expect a gain in one place to cost something elsewhere, and report the cost next to the gain.

## 10. The two reviewer briefs

Use two new agents. Give each only its packet: the brief, the files and the results. The history would tell them what you believe, and they would tend to agree with it.

**Manufacturing.** Find what cannot be made, assembled or taken apart.

- Can each feature be cut, bent or printed as drawn, and in how many setups?
- Is there room for every tool, and for the hand holding it?
- Follow the assembly steps. Does any step block a later one?
- Can a worn or failed part be replaced without destroying another?
- For boards: can each connector be reached, mated and unmated once installed? Do screw heads and tools clear the components?

**Physics.** Find what will not hold, fit or stay cool.

- Redo each fit from the tolerances, cold, at room temperature and hot.
- Follow each load through real contact surfaces. Does any path go through a screw in shear, or through a bearing in a direction it cannot take?
- Is every direction of each part held exactly once?
- Where does the heat go, and what is the temperature at the end of the path?
- For boards: check current per pin and per trace, including the return, and voltage spacing.

Each finding names the part, the place, what was measured and what the limit is. "Looks thin" is not a finding.

The lead then tries to reproduce each one, and gives the person the evidence. Ask of every confirmed miss: which check would have caught this? Propose that check. It is how the next agent avoids the same mistake.

## 11. What this does not prove

- Passing means the listed checks passed. Say what they leave out.
- A cross-section shows one plane. An open chain in it means the mesh has a gap there.
- Overlaps and gaps are measured within one model. Two models do not share a position. STEP files are not covered, and the result names them.
- A closed space with a hair-thin opening to the outside is reported as almost closed, so a person has to look at it.
- Simulated numbers stay estimates until someone measures hardware. Label them that way.
- The lock is a record, not a barrier. It shows a careless or partial edit. It cannot stop anyone who has full access to the files:
  - They can rewrite the locked copy and its log together. The state then reads `locked`. Only the name, time and hash of the lock differ from what the person saw when locking, so the person should keep that hash somewhere else.
  - They can rewrite the card approvals and the log together in the same way. The IDE does notice a change to only one of them: an approval written by hand, an edited one, or an old one put back.
  - They can add one line to the log that looks like an interrupted write. It blocks everything until the person accepts it, so the person must read what the line says before accepting. A line they do not recognise is a reason to stop.
  - They can report false metrics. The IDE compares the numbers it is given. It must measure them itself, and never take one from an agent.
