# Kata safety notes

This document is for the factory engineer or integrator who installs Kata on a Universal Robots cell. It describes what Kata does, what it does not do, and what you must still do yourself. It describes Kata as it is now; it's kept up to date with the code.

## What Kata is and isn't

Kata turns a plain-language instruction into a robot program, checks that program in a digital twin, asks a named person to approve it, and then runs it on a Universal Robots arm through a bridge.

**Kata is not certified, and nothing in Kata makes a cell compliant or "safe" on its own.** Under ISO 10218-2 the *integrated cell* is assessed. That means the integrator's risk assessment (ISO 12100), safety-rated hardware, the UR controller's safety configuration, and validation on site. In Malaysia this sits under the Occupational Safety and Health Act 1994 (as amended in 2022) and DOSH's requirements.

Kata is meant to support that work and to never undermine it. Where this document names a standard, it means "this feature supports work against that standard", and no more than that.

Kata is **not** a safety function. It does not replace emergency stops, guards, interlocks, light curtains, scanners, enabling devices or the controller's safety configuration. Those are hardware, wired to the controller's safety I/O.

## The integrator's responsibilities

Before any run on a real cell, the integrator should confirm and record:

- [ ] A risk assessment for the whole cell has been done (ISO 12100) and kept, including foreseeable misuse and maintenance.
- [ ] Emergency stops are fitted, wired to the controller's safety I/O, and tested (ISO 13850, IEC 60204-1).
- [ ] Safeguarding is fitted and tested: fences with interlocks, scanners or light curtains, or a collaborative setup assessed to ISO/TS 15066.
- [ ] Safety-related parts of the control system meet the performance level the risk assessment requires (ISO 13849-1; ISO 10218 asks for PL d, Category 3 for the safety functions it names).
- [ ] The controller's safety configuration (limits, planes, safeguard stop inputs, tool and payload settings) is set, checked and its checksum recorded.
- [ ] Safety distances are calculated for the cell (ISO 13855) and checked on the floor.
- [ ] The cell's mode in Kata (fenced, scanner or collaborative) matches how the cell is really safeguarded.
- [ ] The bridge PC is at the cell with a clear view of the robot (see below), and the person who confirms a start can see the whole workspace.
- [ ] If the risk assessment calls for a start button wired at the cell, one is fitted. Kata's start confirmation does not replace it.
- [ ] The controller and bridge are on a protected network (see `docs/bridge-network.md`).
- [ ] Operators are trained, and know where the e-stops are and that Kata's Stop is not one.
- [ ] The cell's safety validation record is filled in and signed off (see below), and re-done after any change to the safety configuration.
- [ ] The cell meets any requirement from DOSH or your insurer for inspection and records.

## From plan to motion: the gates, in order

A program has to pass every gate. Each one catches something and misses something.

1. **The plan and the simulation.** The instruction becomes a structured plan, then a program, which the Studio simulates in a digital twin. It checks reach, clearance, payload, collisions of the whole arm, and that each step makes sense.
   - *Catches:* moves the arm can't make, reaching into things the cell model knows about, a heavy part on a light arm.
   - *Doesn't catch:* anything not in the cell model: a person, a loose tool, a part that differs from its model. The simulation is only as true as the cell description.
2. **A clean simulation.** The approval service refuses a program the simulator flagged as having problems.
   - *Catches:* a program saved with known issues.
   - *Doesn't catch:* problems the simulator can't see.
3. **A valid safety validation for the cell.** A cell needs a current safety validation record, signed off by Seventh Axis. Without it, runs are refused. Details below.
   - *Catches:* a cell nobody has reviewed; a cell edited in Kata (layout or safeguarding) since it was signed off.
   - *Doesn't catch:* a change to the controller's own safety configuration. Kata doesn't read that yet, so re-validate after any change to it.
   - Robots marked as URSim at a loopback address (127.0.0.1) skip this gate, since a simulator moves no arm. The bridge refuses to start a robot marked as URSim anywhere else.
   - It also doesn't catch a poor risk assessment. The sign-off checks that the record is complete and consistent. It does not redo your risk assessment and is not a certification.
4. **The right role.** Only an owner or operator of the workspace can approve a run. Teammates with other roles can't.
5. **A signed approval.** The server signs the approval with an Ed25519 key. It is bound to one program (by its script hash), one robot and one run, expires after a short time (five minutes), and can be used once.
   - *Catches:* an edited program, a program sent to the wrong robot, a replayed or stale approval.
   - *Doesn't catch:* an approver who approves without looking. Approving is a decision by a named person.
6. **The bridge re-checks everything.** The bridge verifies the signature, the script hash, the robot and the expiry itself, and will not run anything that fails. It also refuses if the controller's safety mode isn't Normal or Reduced. It does **not** yet compare the controller's live safety checksum with the validated one.
   - *Catches:* a tampered database row, a server fault.
   - *Doesn't catch:* a compromised bridge PC. Treat the bridge PC as part of the control system (see `docs/bridge-network.md`).
7. **Confirmation at the bridge PC.** A verified run waits at the bridge. **It starts only after someone types START at the bridge PC's console.** Only then does the bridge power on the arm, release the brakes and start the program. A bridge running without a console (as a background service) refuses every run, and a Stop sent from the app cancels a run that is waiting.
   - *Catches:* a remote approval that starts a robot with nobody at the cell.
   - *Doesn't catch:* a confirmer who can't see the robot or who confirms by habit. This is a software confirmation on a PC. **It is weaker than a start button wired at the cell, and an integrator may require such a button.** The bridge PC must be at the cell with a clear view of the robot.
8. **Checks inside the program.** The program checks force and, after a grip, that a part is present.
   - *On a real arm* a failed check **stops the program** and shows a message on the pendant.
   - *On URSim* (the simulator, which has no force sensor) they only log.
   - *Doesn't catch:* anything outside what the flange force sensor and the part sensor can see. These are process checks, not personal safety functions.
9. **The controller's own safety system.** Speed and force limits, safety planes, safeguard stops and e-stops are enforced by the controller, whatever Kata sends. This is the layer that protects people.

## Safeguarding mode

Each cell is set to one of three modes:

| Mode | What Kata does |
| --- | --- |
| Fenced | Allows plan speeds up to 1000 mm/s. |
| Scanner | Allows plan speeds up to 1000 mm/s. Safety-zone sizes include the scanner's response time. |
| Collaborative | Caps TCP speed at **250 mm/s**. |

The simulator and the approval service both enforce the cap. (The force and part checks stop the program on any real arm, whatever the mode.) The mode is a statement of how the cell is safeguarded, and it is the integrator's to get right. Kata can't see whether a fence is closed or a scanner is working. A cell set to "collaborative" still needs a risk assessment to ISO/TS 15066 and the controller configured for it.

For scanner cells, the Studio sizes the protective-stop field with ISO 13855's formula for a horizontal field, S = 1600 mm/s × T + (1200 − 0.4 × H, at least 850 mm), measured from the arm's reach plus its tool. T is the robot's stopping time plus the scanner's response time; H is the scanning plane's height. Enter the cell's own figures in the cell editor: the stopping-time limit from the controller's safety configuration and the scanner's datasheet. Until you do, Kata uses stated assumptions (500 ms, 80 ms, 300 mm) and says so. The result is a design aid. Check it against your risk assessment and measure the real stopping performance on site.

## Safety validation record

Each cell has a record holding:

- the risk-assessment reference,
- the safeguarding mode,
- the controller's safety-configuration checksum, as read from the pendant,
- who validated it, and the date.

A workspace owner records it in the cell editor. **Seventh Axis signs it off, with a second factor (an authenticator app), before any run on that cell on a real robot.** Customers' owners and operators still approve their own runs.

The sign-off is bound to the cell as it was submitted: editing the cell in Kata (its layout or safeguarding) means it must be validated again. Kata can't yet see the controller's own safety configuration, so after any change to it, record a new validation yourself.

This sign-off is a gate in Kata's workflow. It is not a certification and doesn't replace the integrator's or the plant's own sign-off.

## Stop is not an emergency stop

The Stop button in the app sends a program stop (`stopj`, a controlled deceleration) over the network. It is **not an emergency stop**, it isn't safety-rated, and it can fail if the network, the bridge PC or the controller's network service fails.

The emergency stop is the red button on the pendant and the ones wired at the cell. Anyone at the cell can use them at any time. Protective and safeguard stops come from the controller's safety system and are not delayed or filtered by Kata.

## What happens when something goes wrong

- **A fault or safety stop on the controller** (protective stop, safeguard stop, e-stop, violation, fault). The bridge treats any safety mode other than Normal or Reduced as a stop: it ends the run and reports it as faulted. The arm must be cleared and restarted on the pendant, and the run can't be resumed; a new approval is needed.
- **A failed force or part check.** On a real arm the program halts and shows a message on the pendant. The run is reported as faulted.
- **Stop pressed in the app.** The bridge sends `stopj` and reports the run as stopped. Stop never needs an approval. It is a convenience, not a safety function.
- **Network connection lost.** Once a program is on the controller it runs on the controller, and keeps running until it finishes or something stops it. Losing the internet connection, or the link between the app and the bridge, **does not stop it** and means the in-app Stop can't reach the robot. Use the e-stop. Cell safeguarding must be designed on the assumption that Kata may be unreachable at any time. The bridge refuses new runs while it can't verify them. If the bridge process itself is shut down during a run, it sends a stop first.
- **An approval expires.** The approval lasts five minutes. If nobody confirms the start at the bridge PC in time, the bridge refuses the run and the approval lapses. Approve again.
- **The cell is edited after sign-off.** Runs on that cell are refused until a new validation is signed off. (A change to the controller's own safety configuration isn't detected by Kata: re-validate after one.)

## Security measures that support the above

These support IEC 62443 (zones, conduits and the security requirements of IEC 62443-3-3 and 4-2) and good web-application practice. They aren't a certification.

- Security headers on the web app.
- The bridge holds a refresh token issued at pairing, not an account password.
- Rate limits on approving, pairing, planning and validations. Stopping is never limited.
- A second factor for approving a cell's safety validation.
- An append-only audit log of approvals, run outcomes (including stops), robot and pairing changes, cell edits, validation reviews and admin changes. Database triggers write it and refuse any edit or deletion; workspace owners can read their own.
- The controller's own network ports (Dashboard, primary/secondary, RTDE) have no authentication by design. The network around them has to protect them. See `docs/bridge-network.md`.

## Standards and the limits of each feature

| Kata feature | Standard it supports | The limit |
| --- | --- | --- |
| Start only after confirmation at the bridge PC | ISO 10218-1 and IEC 60204-1 (start and control of starting) | A software confirmation on a PC, not a safety-rated or hard-wired start. The integrator may require a start button wired at the cell. |
| In-app Stop labelled "not an emergency stop" | ISO 13850, IEC 60204-1 | The Stop is a network program stop. Emergency stop is the hardware's job. |
| Safeguarding mode per cell, 250 mm/s cap when collaborative | ISO 10218-2, ISO/TS 15066 | Kata doesn't know if the safeguarding really works. The cap is a plan limit, not a force or pressure limit on a person. |
| Scanner field sizes from ISO 13855 | ISO 13855, ISO 10218-2 | A design aid from the figures you enter (or flagged assumptions). Measure the real cell. |
| Safety validation record, signed off by Seventh Axis | ISO 12100, ISO 10218-2 | Records and checks consistency, and ties the sign-off to the cell as edited in Kata. It doesn't perform or replace the risk assessment, and doesn't yet read the controller's live checksum. |
| Controller safety-mode checks before and during a run | ISO 10218-2, IEC 60204-1 | The bridge reads the mode over the network; the controller's own safety system is what protects people. |
| Force and part-present checks in the program | ISO 10218-2 (process integrity, not personal safety) | Not safety-rated. They only stop the program on a real arm, and only log on URSim. |
| Signed, single-use, time-limited approvals bound to script and robot | IEC 62443-3-3 and 4-2 (authentication, integrity, non-repudiation of commands) | Trust rests on the signing key and on the person approving. |
| Digital-twin simulation before approval | ISO 12100 (design and verification aid) | Only as accurate as the cell model. It doesn't see people or unmodelled objects. |
| Audit log | IEC 62443-3-3 (audit and accountability) | Records events; it doesn't prevent them. |
| Security headers, rate limits, bridge refresh token | IEC 62443-4-2, web security practice | Protect the web app and bridge credentials, not the controller. |
| Network guidance for the bridge | IEC 62443-3-3 (zones and conduits) | Guidance only. You build and test the segmentation. |
| Safety-related control hardware (not Kata) | ISO 13849-1 | Provided by the integrator and the hardware. |

## Reporting a safety issue

If you find a way Kata could move a robot when it shouldn't, skip a gate, or mislead an operator about safety, contact Seventh Axis straight away. Stop using the affected cell until you hear back.

<!-- TODO: the safety@ address on the company's domain isn't set up yet. Replace "contact Seventh Axis" with the address once it exists. -->

Please include: what you saw, the robot model and controller software version, the Kata version, and whether it was a real arm or URSim. Don't post it publicly before we've had a chance to fix it.
