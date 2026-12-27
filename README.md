# @dodgy-cloud/oci-network

Swamp behaviors for Oracle Cloud Infrastructure (OCI) networking.

| Type                                     | What it manages                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `@dodgy-cloud/oci-network/vcn`           | A virtual cloud network                                                             |
| `@dodgy-cloud/oci-network/subnet`        | A regional subnet, private unless `public` is set                                   |
| `@dodgy-cloud/oci-network/gateway`       | An internet, NAT or service gateway (`kind`)                                        |
| `@dodgy-cloud/oci-network/route-table`   | A route table, or with `useVcnDefault` the one the VCN came with                    |
| `@dodgy-cloud/oci-network/security-list` | A security list's rules, or with `useVcnDefault` those of the one the VCN came with |
| `@dodgy-cloud/oci-network/nsg`           | A network security group and its rules                                              |

IPv6, DHCP options, peering, DRGs and public IPs are not covered yet.

## Methods

Every type has the same four:

- `create` makes the resource and waits until it is available. One of the same
  name is adopted unchanged; its differences are listed in `drift`.
- `update` applies the settings that differ. Routes and rules are the whole
  list: any other is removed. Settings OCI fixes at creation (CIDR blocks, DNS
  labels, a subnet's `public`) make it stop before it changes anything.
- `sync` only reads: it refreshes the stored state and `drift`.
- `delete` needs `confirm`, the display name. Nothing is deleted along with it:
  OCI refuses while something still uses the resource.

OCI allows several resources with one display name. A name that matches more
than one is an error.

## Example

**A new VCN's default security list allows SSH from anywhere**, and subnets use
it unless told otherwise. `main-default-rules` below closes it.

```yaml
# @dodgy-cloud/oci-network/vcn: main-vcn
globalArguments:
  profile: my-profile
  compartmentId: ocid1.compartment.oc1..aaaa
  displayName: main
  dnsLabel: main
  cidrBlocks: [192.0.2.0/24]
---
# @dodgy-cloud/oci-network/security-list: main-default-rules
globalArguments:
  profile: my-profile
  compartmentId: ocid1.compartment.oc1..aaaa
  vcnId: ${{ data.latest("main-vcn", "vcn").attributes.id }}
  useVcnDefault: true
  ingress: []
  egress:
    - { destination: 0.0.0.0/0, protocol: all }
---
# @dodgy-cloud/oci-network/gateway: main-nat
globalArguments:
  profile: my-profile
  compartmentId: ocid1.compartment.oc1..aaaa
  vcnId: ${{ data.latest("main-vcn", "vcn").attributes.id }}
  kind: nat
  displayName: nat
---
# @dodgy-cloud/oci-network/route-table: main-private-routes
globalArguments:
  profile: my-profile
  compartmentId: ocid1.compartment.oc1..aaaa
  vcnId: ${{ data.latest("main-vcn", "vcn").attributes.id }}
  displayName: private
  routes:
    - destination: 0.0.0.0/0
      gatewayId: ${{ data.latest("main-nat", "gateway").attributes.id }}
---
# @dodgy-cloud/oci-network/subnet: main-private
globalArguments:
  profile: my-profile
  compartmentId: ocid1.compartment.oc1..aaaa
  vcnId: ${{ data.latest("main-vcn", "vcn").attributes.id }}
  displayName: private
  dnsLabel: private
  cidrBlock: 192.0.2.0/26
  routeTableId: ${{ data.latest("main-private-routes", "routeTable").attributes.id }}
```

```bash
swamp behavior run main-vcn create
swamp behavior run main-default-rules update   # the list exists already
swamp behavior run main-nat create
swamp behavior run main-private-routes create
swamp behavior run main-private create
```

Rules name a `source` (ingress) or `destination` (egress): a CIDR block, the
`serviceCidr` of a service gateway, or in an NSG the OCID of another NSG.
`protocol` is `all`, `tcp`, `udp`, `icmp`, `icmpv6` or a number, and `ports` one
port or a range (`"443"`, `"8000-8080"`).

## Credentials

By default the `DEFAULT` profile of `~/.oci/config`; `profile` and `configFile`
pick another. `auth` selects a session token, instance principal or resource
principal. Or set `tenancyId`, `userId`, `fingerprint` and `privateKey`, the
last from a vault. To manage networks, the user's group needs:

```text
Allow group <group> to manage virtual-network-family in compartment <compartment>
```
