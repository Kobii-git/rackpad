// Apply later migrations in reverse order when constructing legacy fixtures.
export const DOWNGRADE_TO_79 = "";
export const DOWNGRADE_TO_78 = `
  ${DOWNGRADE_TO_79}
  DROP TRIGGER gwn_source_change;
  DROP TABLE gwnWireless;
`;
export const DOWNGRADE_TO_77 = `
  ${DOWNGRADE_TO_78}
  DROP TRIGGER ipam_subnets_DELETE;
  DROP TRIGGER ipam_subnets_UPDATE;
  DROP TRIGGER ipam_ipv6Prefixes_DELETE;
  DROP TRIGGER ipam_ipv6Prefixes_UPDATE;
  DROP TRIGGER ipv6_device_move;
  DROP TRIGGER ipv6_vlan_move;
  DROP TABLE ipamSnapshotMarks;
  DROP TABLE ipamExceptions;
  DROP TABLE ipamObservations;
  DROP TABLE ipv6Addresses;
  DROP TABLE ipv6Prefixes;
`;
export const DOWNGRADE_TO_76 = `
  ${DOWNGRADE_TO_77}
  DROP TRIGGER topology_link_insert;
  DROP TRIGGER topology_link_update;
  DROP TRIGGER topology_port_update;
  DROP TRIGGER topology_device_update;
  DROP TABLE topologyEvidence;
  DROP TABLE topologyExclusions;
`;
export const DOWNGRADE_TO_75 = `
  ${DOWNGRADE_TO_76}
  DROP TABLE machineDeliveries;
  DROP TABLE machineWebhooks;
  DROP TABLE machineProposals;
  DROP TABLE machineObservations;
  DROP TABLE machineTokens;
`;
export const DOWNGRADE_TO_74 = `
  ${DOWNGRADE_TO_75}
  DROP TRIGGER storage_source_move;
  DROP TRIGGER storage_mapping_move;
  DROP TABLE storageDiskMappings;
  DROP TABLE storageSources;
`;
export const DOWNGRADE_TO_73 = `
  ${DOWNGRADE_TO_74}
  DROP TABLE documentationPageMetadata;
  DROP TABLE documentationSources;
`;
export const DOWNGRADE_TO_70 = `
  ${DOWNGRADE_TO_73}
  DROP TABLE logicalCanvasPositions;
  DROP TRIGGER availability_move;
  DROP TRIGGER availability_event;
  DROP TRIGGER availability_created;
  DROP TRIGGER availability_removed;
  DROP TRIGGER availability_ip;
  DROP TRIGGER availability_vlan;
  DROP TRIGGER availability_ssid;
  DROP TRIGGER availability_associated;
  DROP TRIGGER availability_disassociated;
  DROP TRIGGER availability_docker;
  DROP TRIGGER availability_guest;
  DROP TABLE availabilityPolicy;
  DROP TABLE availabilityMaintenance;
  DROP TABLE availabilityEvents;
  DROP TABLE monitorAvailability;
  DROP TABLE deviceAvailability;
  DROP TABLE discoveryPresence;
  ALTER TABLE discoveryScanSchedules DROP COLUMN neighborInterface;
  ALTER TABLE dockerContainerLinks DROP COLUMN networkObservations;
  ALTER TABLE dockerImportSources DROP COLUMN inventoryOptions;
`;
