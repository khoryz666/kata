# Deploying the bridge: network guide

The bridge is the program that runs next to a Universal Robots arm and links it to Kata. This page says where to put it and how to protect the network around it. Read it with `SAFETY.md`.

This is guidance, not a certification. The integrator designs, builds and tests the network as part of the cell.

## Why this matters

The UR controller's network ports have **no authentication by design**. Anything that can reach them can send the robot a program. The bridge needs three of those ports, and so can an attacker on the same network. The aim is that only the bridge PC can reach them.

IEC 62443-3-3 describes this as **zones and conduits**: group the assets that share a security need into a zone, and control every path (conduit) in and out. For a Kata cell:

- **Zone: the cell.** The UR controller and the bridge PC.
- **Conduit: bridge PC to the internet.** Outbound HTTPS only.
- **Everything else** on the plant network is outside the zone and has no path in.

## Where the bridge PC sits

- **At the cell, with a clear view of the robot.** A run starts only after someone confirms it at the bridge PC, so the person at that screen has to see the robot and its workspace. A PC in an office, or out of sight, defeats the point of the confirmation.
- Put it where only authorised staff can get at it, and lock the screen when nobody is there.
- This confirmation is weaker than a start button wired at the cell. Your integrator may require one as well. See `SAFETY.md`.

## Network layout

1. Put the controller and the bridge PC on **their own network segment or VLAN**, separate from the office and plant networks. A small managed switch or a second network card on the bridge PC is enough.
2. Give both fixed addresses.
3. Don't connect the controller to the plant network, and don't give it a route to the internet.
4. Don't enable port forwarding to the controller, or to the bridge PC, from anywhere.

## Limit the controller's ports to the bridge PC

Use UR's network or firewall settings on the controller (in the PolyScope security settings; the name varies by software version) to accept connections **only from the bridge PC's address** on:

| Port | What it is | Used by the bridge for |
| --- | --- | --- |
| 29999 | Dashboard Server | Power on, brake release, stopping programs |
| 30001 | Primary interface | Sending programs |
| 30002 | Secondary interface | Sending programs |
| 30004 | RTDE | Live state: joints, safety mode, force |

If you can't filter on the controller, filter on the switch or a firewall in front of it, with the same rule. Block the controller's other ports as well, unless you have a reason to keep them (for example the pendant or a fieldbus).

The remote-control mode the bridge needs is a setting on the controller. Restrict who can change it with the controller's password and user roles.

## Outbound only

The bridge PC needs to make **outbound HTTPS (port 443) connections only**, to:

- Supabase (your Kata workspace's project URL), and
- the Kata site (`kata-seventh-axis.vercel.app` at the time of writing, or the address set in `SEVENTH_AXIS_URL`).

Allow those names and block the rest of the internet if you can. **No inbound connections from the internet**: the bridge opens the connection out, so it needs no inbound rule. Don't expose remote desktop or file sharing on the bridge PC to the internet.

## Keep the bridge PC in good shape

- Install operating system and security updates regularly.
- Run the bridge under a **normal (non-administrator) user account**, not the one that administers the PC.
- Use a strong password for that account, and give the PC a screen lock.
- Don't use the bridge PC for browsing, email or other software.
- Keep removable media off it, or controlled.

## What the bridge stores on disk

The bridge keeps one file, `bridge.json` in the `.seventh-axis` folder in the user's home directory (for example `C:\Users\<name>\.seventh-axis\bridge.json`). It holds:

- the robot's id, name, model and address,
- the Kata server address and its public key,
- the bridge's credential.

The credential is a **bridge-only refresh token**, not a password, and on Windows it is encrypted with DPAPI where available, so only that Windows user on that PC can read it. Older configs that hold a password are migrated the next time the bridge starts. The file is readable by its owner only.

The bridge doesn't keep a copy of your programs or a log of runs on disk. Those live in your Kata workspace.

Treat the file as a secret. Don't copy it between PCs, and don't put it in backups that others can read.

## Unpairing and revoking

- **Revoke from the workspace.** In the Kata app, on the Robots page, an owner clicks **Unpair bridge** (or removes the robot). That deletes the bridge's sign-in, so its token stops working at once. Pairing a new bridge also revokes the old one.
- **Remove from the PC.** Stop the bridge, then delete `bridge.json` from the `.seventh-axis` folder. The PC is then unpaired.
- **If the bridge PC is lost, stolen or you suspect it's compromised:** revoke it in the workspace first, then unpair the PC, then check the audit log for approvals, runs and stops you don't recognise. Contact Seventh Axis if you need help (see `SAFETY.md`).
- To pair again, create a new pairing code for the robot. Codes are single-use and expire.

## A quick check

- [ ] The bridge PC is at the cell and sees the robot.
- [ ] The controller and bridge are on their own segment or VLAN.
- [ ] From another PC on the plant network, ports 29999, 30001, 30002 and 30004 on the controller don't answer.
- [ ] From the bridge PC they do.
- [ ] The bridge PC can make outbound HTTPS connections and nothing can connect in.
- [ ] The bridge runs as a non-admin user, and the PC is patched.
- [ ] You know how to unpair it.

## Standards

IEC 62443-3-3 (zones and conduits, security requirements for systems), IEC 62443-4-2 (component requirements, including credentials), and ISO 10218-2 for the integrated cell. Check which edition and which requirements your project is held to.
