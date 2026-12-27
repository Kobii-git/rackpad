# Integration acceptance on real installations

[Issue #273](https://github.com/Kobii-git/rackpad/issues/273) tracks checks
on an operator's own devices and clients. A container, SDK or simulated
response verifies only the environment it exercised. The checks below remain
open until a matching result is recorded. Native Proxmox LXC has a separate
[guest lifecycle and soak procedure](PROXMOX_NATIVE_LXC.md).

Use an authorized installation and a disposable lab with synthetic records.
Keep device access read-only. Select the checks relevant to the equipment
available. Avoid interrupting equipment or disconnecting power.

| Installation | What to verify |
| --- | --- |
| Cisco Catalyst running IOS-XE | With the existing [SNMPv3 authPriv profile](SNMP.md), confirm authenticated polling and compare the interface inventory, names and status with the switch. |
| Physical UPS through NUT | Compare reported identity, power state and available battery readings with the UPS console. Record unsupported readings separately. |
| Physical BMC or iDRAC through Redfish | Compare the reported system and hardware health with the management console using a read-only account. |
| Glances or PatchMon on a real host | Compare host identity, metrics or patch counts, and the reading time with the source. Record both source and agent versions where relevant. |
| Home Assistant | Record registry permissions and compare expected device and entity coverage. Note missing groups or warnings for restricted access. |
| An operator's [MCP client](MCP.md) | Verify reads stay within the chosen lab. With proposal permission, submit a small synthetic change and inspect it in Rackpad before applying. Revoke the token and verify that the client can no longer use it. |
| Subscribed ntfy client | Use the [notification test](SERVICES_AND_ALERTS.md) with a private test subscription. Confirm actual receipt and record the delay. |

When a reporter can reproduce their original setup, also check custom
container user permissions and persistence after restart, compare scanner
results with the exact image digest and runtime version, or use a disposable
[hardware template](HARDWARE_TEMPLATES.md) to verify export, reimport,
rotation and naming.

## Recording a result

For each check, record the Rackpad version and deployment type, device model
or client, firmware or software versions, the step tested, expected behavior
and actual result. Mark it **Pass**, **Fail** or **Blocked**. Include a
reason for any blocked step and the first failing step for a failure.
Open a separate defect only for a confirmed current problem.

Remove credentials, tokens, subscription details, device identifiers,
addresses, private hostnames and personal information from diagnostics.
Never attach raw configuration, database files, backups or unredacted logs.
