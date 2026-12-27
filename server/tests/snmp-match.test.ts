import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateSnmpMatch,
  isValidSnmpRegex,
  matchPortForInterface,
  matchPortsForInterfaces,
  operStatusToLinkState,
} from "../lib/snmp-match.js";

test("evaluateSnmpMatch supports equals, notEquals, in, and any modes", () => {
  assert.equal(evaluateSnmpMatch("equals", "1", "1"), true);
  assert.equal(evaluateSnmpMatch("equals", "2", "1"), false);
  assert.equal(evaluateSnmpMatch("notEquals", "2", "1"), true);
  assert.equal(evaluateSnmpMatch("notEquals", "1", "1"), false);
  assert.equal(evaluateSnmpMatch("in", "2", "1,2,3"), true);
  assert.equal(evaluateSnmpMatch("in", "4", "1,2,3"), false);
  assert.equal(evaluateSnmpMatch("any", "anything", ""), true);
  assert.equal(evaluateSnmpMatch(null, "value", ""), true);
  assert.equal(evaluateSnmpMatch(null, "1", "1"), true);
  assert.equal(evaluateSnmpMatch(null, "value", "1"), false);
  assert.equal(evaluateSnmpMatch("regex", "sw-core-01", "^sw-[a-z]+-\\d+$"), true);
  assert.equal(evaluateSnmpMatch("regex", "sw-core-01", "(a+)+$"), false);
  assert.equal(evaluateSnmpMatch("regex", "value", "(?=value)"), false);
  assert.equal(evaluateSnmpMatch("regex", "x".repeat(4097), ".*"), false);
});

test("SNMP regex validation accepts bounded RE2 patterns and rejects unsupported syntax", () => {
  assert.equal(isValidSnmpRegex("^sw-[a-z]+-\\d+$"), true);
  assert.equal(isValidSnmpRegex("(?=value)"), false);
  assert.equal(isValidSnmpRegex(""), false);
  assert.equal(isValidSnmpRegex("x".repeat(201)), false);
});

test("matchPortForInterface prefers snmpIfIndex then normalized port names", () => {
  const ports = [
    { id: "port-1", name: "Gi0/1", snmpIfIndex: null },
    { id: "port-2", name: "eth2", snmpIfIndex: 2 },
  ];

  const byIndex = matchPortForInterface(ports, {
    ifIndex: 2,
    descr: "Ethernet2",
    operStatusOid: "1.3.6.1.2.1.2.2.1.8.2",
  });
  assert.equal(byIndex, "port-2");

  const byName = matchPortForInterface(
    [{ id: "port-3", name: "Gi0/3", snmpIfIndex: null }],
    {
      ifIndex: 3,
      descr: "GigabitEthernet0/3",
      name: "Gi0/3",
      operStatusOid: "1.3.6.1.2.1.2.2.1.8.3",
    },
  );
  assert.equal(byName, "port-3");
});

test("Omada interface discovery matches all physical ports by label and leaves the VLAN unmatched", () => {
  const ports = Array.from({ length: 28 }, (_, index) => ({
    id: `port-${index + 1}`,
    name: `Port ${index + 1}`,
  }));
  for (let number = 1; number <= ports.length; number++) {
    const ifIndex = 49152 + number;
    const media = number <= 24 ? "two" : "ten";
    assert.equal(matchPortForInterface(ports, {
      ifIndex,
      descr: `${media}-gigabitEthernet 1/0/${number}`,
      operStatusOid: `1.3.6.1.2.1.2.2.1.8.${ifIndex}`,
    }), `port-${number}`);
  }
  assert.equal(matchPortForInterface(ports, {
    ifIndex: 1,
    descr: "Vlan-interface1",
    alias: "Port 1",
    operStatusOid: "1.3.6.1.2.1.2.2.1.8.1",
  }), null);
});

test("interface matching preserves explicit bindings and rejects ambiguous or synthetic matches", () => {
  const entry = {
    ifIndex: 11,
    descr: "GigabitEthernet1/0/11",
    name: "Gi1/0/11",
    alias: "Port 1",
    operStatusOid: "1.3.6.1.2.1.2.2.1.8.11",
  };
  const short = { id: "short", name: "Port 1" };
  const exact = { id: "exact", name: "Gi1/0/11" };
  const ambiguous = { id: "duplicate", name: "GigabitEthernet1/0/11" };
  const bound = { ...short, snmpIfIndex: 11 };

  assert.equal(matchPortForInterface([short, exact], entry), "exact");
  assert.equal(matchPortForInterface([exact, bound], entry), "short");
  assert.equal(matchPortForInterface([bound, { ...exact, snmpIfIndex: 11 }], entry), null);
  assert.equal(matchPortForInterface([short, exact, ambiguous], entry), null);
  assert.equal(matchPortForInterface([{ ...exact, snmpIfIndex: 31 }, short], entry), null);
  assert.equal(matchPortForInterface([short], { ...entry, descr: "uplink", name: null }), "short");
  assert.equal(matchPortForInterface([{ id: "number", name: "Port 11" }], {
    ...entry, descr: "unmapped", name: null, alias: null,
  }), null);
  assert.equal(matchPortForInterface([{ id: "near", name: "Gi1/01/1" }], {
    ...entry, alias: null,
  }), null);
  assert.equal(matchPortForInterface([{ id: "stack", name: "Port 11" }], {
    ...entry, descr: "two-gigabitEthernet 2/0/11", name: null, alias: null,
  }), null);
});

test("discovery does not offer a port claimed by two interfaces", () => {
  const interfaces = [11, 12].map(ifIndex => ({
    ifIndex,
    descr: "Gi1/0/11",
    operStatusOid: `1.3.6.1.2.1.2.2.1.8.${ifIndex}`,
  }));
  const port = { id: "port-11", name: "Gi1/0/11" };
  assert.equal(matchPortsForInterfaces([port], interfaces).size, 0);
  assert.deepEqual([...matchPortsForInterfaces([{ ...port, snmpIfIndex: 11 }], interfaces)], [[11, port.id]]);
});

test("operStatusToLinkState maps monitor results to port link states", () => {
  assert.equal(operStatusToLinkState("online"), "up");
  assert.equal(operStatusToLinkState("offline"), "down");
  assert.equal(operStatusToLinkState("unknown"), "unknown");
});
