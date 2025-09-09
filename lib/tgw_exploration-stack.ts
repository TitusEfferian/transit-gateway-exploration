import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  Vpc,
  IpAddresses,
  SubnetType,
  CfnTransitGateway,
  CfnTransitGatewayRouteTable,
  CfnTransitGatewayAttachment,
  CfnTransitGatewayRouteTableAssociation,
  CfnTransitGatewayRouteTablePropagation,
  CfnRoute,
  Instance,
  InstanceType,
  MachineImage,
  SecurityGroup,
  Peer,
  Port,
  InterfaceVpcEndpointAwsService,
} from "aws-cdk-lib/aws-ec2";

type VpcSpec = { key: string; cidr: string; az: string };

export class TgwExplorationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---- 1) Define VPCs (single AZ, isolated-only) ----
    const hubSpec: VpcSpec = {
      key: "Hub",
      cidr: "10.100.0.0/16",
      az: "ap-northeast-1a",
    };
    const spokeSpecs: VpcSpec[] = [
      { key: "A", cidr: "10.0.0.0/16", az: "ap-northeast-1a" },
      { key: "B", cidr: "10.1.0.0/16", az: "ap-northeast-1c" },
      { key: "C", cidr: "10.2.0.0/16", az: "ap-northeast-1a" },
      { key: "D", cidr: "10.3.0.0/16", az: "ap-northeast-1c" },
    ];
    const pair = new Set(["A", "D"]); // <-- exception pair that can talk to each other

    const buildVpc = (s: VpcSpec) => {
      const vpc = new Vpc(this, `Vpc${s.key}`, {
        vpcName: `MyVPC-${s.key}`,
        ipAddresses: IpAddresses.cidr(s.cidr),
        availabilityZones: [s.az],
        subnetConfiguration: [
          {
            cidrMask: 24,
            name: "Isolated",
            subnetType: SubnetType.PRIVATE_ISOLATED,
          },
        ],
        natGateways: 0,
      });
      const iso = vpc.selectSubnets({
        subnetType: SubnetType.PRIVATE_ISOLATED,
        onePerAz: true,
      });
      return { vpc, iso };
    };

    const hub = buildVpc(hubSpec);
    const spokes = spokeSpecs.map(buildVpc);

    // ---- 2) Transit Gateway + TGW route tables ----
    const tgw = new CfnTransitGateway(this, "Tgw", {
      defaultRouteTableAssociation: "disable",
      defaultRouteTablePropagation: "disable",
      dnsSupport: "enable",
      description: "TGW for Hub-and-Spoke with A<->D exception",
      tags: [{ key: "Name", value: "MyTransitGateway" }],
    });

    const hubRt = new CfnTransitGatewayRouteTable(this, "TgwRtHub", {
      transitGatewayId: tgw.ref,
    });
    const spokeRt = new CfnTransitGatewayRouteTable(this, "TgwRtSpoke", {
      transitGatewayId: tgw.ref,
    });
    const pairRtAD = new CfnTransitGatewayRouteTable(this, "TgwRtPairAD", {
      transitGatewayId: tgw.ref,
    });

    // ---- 3) Attach HUB; associate to HubRt; propagate to SpokeRt and PairRtAD ----
    const hubAtt = new CfnTransitGatewayAttachment(this, "AttHub", {
      transitGatewayId: tgw.ref,
      vpcId: hub.vpc.vpcId,
      subnetIds: hub.iso.subnetIds, // one per AZ
    });
    new CfnTransitGatewayRouteTableAssociation(this, "AssocHub", {
      transitGatewayAttachmentId: hubAtt.ref,
      transitGatewayRouteTableId: hubRt.ref,
    });
    new CfnTransitGatewayRouteTablePropagation(this, "PropHubToSpoke", {
      transitGatewayAttachmentId: hubAtt.ref,
      transitGatewayRouteTableId: spokeRt.ref,
    });
    new CfnTransitGatewayRouteTablePropagation(this, "PropHubToPairAD", {
      transitGatewayAttachmentId: hubAtt.ref,
      transitGatewayRouteTableId: pairRtAD.ref,
    });

    // ---- 4) Attach SPOKES ----
    const spokeAtts = spokes.map(({ vpc, iso }, idx) => {
      const key = spokeSpecs[idx].key;

      const att = new CfnTransitGatewayAttachment(this, `Att${key}`, {
        transitGatewayId: tgw.ref,
        vpcId: vpc.vpcId,
        subnetIds: iso.subnetIds,
      });

      // Association: A & D -> PairRtAD; B & C -> SpokeRt
      new CfnTransitGatewayRouteTableAssociation(this, `Assoc${key}`, {
        transitGatewayAttachmentId: att.ref,
        transitGatewayRouteTableId: pair.has(key) ? pairRtAD.ref : spokeRt.ref,
      });

      // Propagate all spokes into HubRt (so Hub can reach them)
      new CfnTransitGatewayRouteTablePropagation(this, `Prop${key}ToHub`, {
        transitGatewayAttachmentId: att.ref,
        transitGatewayRouteTableId: hubRt.ref,
      });

      // Propagate only A & D into PairRtAD (so A <-> D works)
      if (pair.has(key)) {
        new CfnTransitGatewayRouteTablePropagation(this, `Prop${key}ToPairAD`, {
          transitGatewayAttachmentId: att.ref,
          transitGatewayRouteTableId: pairRtAD.ref,
        });
      }
      return { key, vpc, iso, att };
    });

    // ---- 5) One VPC-side route per VPC: send non-local to TGW ----
    const addVpcRouteToTgw = (
      sel: typeof hub.iso,
      name: string,
      dependsOn: CfnTransitGatewayAttachment,
    ) => {
      sel.subnets.forEach((sn, i) => {
        const r = new CfnRoute(this, `VpcDefaultToTgw-${name}-${i}`, {
          routeTableId: sn.routeTable.routeTableId,
          destinationCidrBlock: "0.0.0.0/0",
          transitGatewayId: tgw.ref,
        });
        r.addDependency(dependsOn);
      });
    };
    addVpcRouteToTgw(hub.iso, "Hub", hubAtt);
    spokeAtts.forEach((s) => addVpcRouteToTgw(s.iso, s.key, s.att));

    // ------------- helpers -------------
    const addSsmEndpoints = (
      vpc: Vpc,
      sel: ReturnType<Vpc["selectSubnets"]>,
      label: string,
    ) => {
      vpc.addInterfaceEndpoint(`Ssm-${label}`, {
        service: InterfaceVpcEndpointAwsService.SSM,
        subnets: { subnets: sel.subnets },
      });
      vpc.addInterfaceEndpoint(`SsmMsgs-${label}`, {
        service: InterfaceVpcEndpointAwsService.SSM_MESSAGES,
        subnets: { subnets: sel.subnets },
      });
      vpc.addInterfaceEndpoint(`Ec2Msgs-${label}`, {
        service: InterfaceVpcEndpointAwsService.EC2_MESSAGES,
        subnets: { subnets: sel.subnets },
      });
    };

    const launchHost = (
      scope: cdk.Stack,
      id: string,
      vpc: Vpc,
      sel: ReturnType<Vpc["selectSubnets"]>,
      sg: SecurityGroup,
      banner: string,
    ) => {
      const inst = new Instance(scope, id, {
        vpc,
        vpcSubnets: { subnets: sel.subnets },
        instanceType: new InstanceType("t3.micro"),
        machineImage: MachineImage.latestAmazonLinux2023(),
        securityGroup: sg,
        ssmSessionPermissions: true,
      });
      inst.addUserData(
        `echo '${banner}' > /home/ec2-user/index.html`,
        "nohup python3 -m http.server 8080 --directory /home/ec2-user >/var/log/http.log 2>&1 &",
      );
      return inst;
    };

    // ------------- endpoints in EVERY VPC -------------
    addSsmEndpoints(hub.vpc, hub.iso, "Hub");
    spokes.forEach((s, i) => addSsmEndpoints(s.vpc, s.iso, spokeSpecs[i].key));

    // ------------- security groups -------------
    const hubSg = new SecurityGroup(this, "SgHubHost", {
      vpc: hub.vpc,
      allowAllOutbound: true,
    });
    // Hub accepts from ALL spokes (HTTP 8080 + ICMP)
    spokeSpecs.forEach((s) => {
      hubSg.addIngressRule(
        Peer.ipv4(s.cidr),
        Port.tcp(8080),
        `HTTP from VPC ${s.key}`,
      );
      hubSg.addIngressRule(
        Peer.ipv4(s.cidr),
        Port.icmpPing(),
        `ICMP from VPC ${s.key}`,
      );
    });

    // Build SG per spoke: allow from Hub; plus allow A<->D exception
    const aSpec = spokeSpecs.find((s) => s.key === "A")!;
    const dSpec = spokeSpecs.find((s) => s.key === "D")!;

    const spokeSgs = spokes.map((s, i) => {
      const key = spokeSpecs[i].key;
      const sg = new SecurityGroup(this, `SgSpoke${key}`, {
        vpc: s.vpc,
        allowAllOutbound: true,
      });

      // Always allow from the Hub
      sg.addIngressRule(
        Peer.ipv4(hubSpec.cidr),
        Port.tcp(8080),
        "HTTP from Hub",
      );
      sg.addIngressRule(
        Peer.ipv4(hubSpec.cidr),
        Port.icmpPing(),
        "ICMP from Hub",
      );

      // Exception: A <-> D
      if (key === "A") {
        sg.addIngressRule(
          Peer.ipv4(dSpec.cidr),
          Port.tcp(8080),
          "HTTP from VPC D",
        );
        sg.addIngressRule(
          Peer.ipv4(dSpec.cidr),
          Port.icmpPing(),
          "ICMP from VPC D",
        );
      }
      if (key === "D") {
        sg.addIngressRule(
          Peer.ipv4(aSpec.cidr),
          Port.tcp(8080),
          "HTTP from VPC A",
        );
        sg.addIngressRule(
          Peer.ipv4(aSpec.cidr),
          Port.icmpPing(),
          "ICMP from VPC A",
        );
      }
      return sg;
    });

    // ------------- launch one host in Hub + EVERY spoke -------------
    const hostHub = launchHost(
      this,
      "HostHub",
      hub.vpc,
      hub.iso,
      hubSg,
      "hello from HUB",
    );
    new cdk.CfnOutput(this, "HubPrivateIp", {
      value: hostHub.instancePrivateIp,
    });

    spokes.forEach((s, i) => {
      const key = spokeSpecs[i].key;
      const host = launchHost(
        this,
        `Host${key}`,
        s.vpc,
        s.iso,
        spokeSgs[i],
        `hello from SPOKE ${key}`,
      );
      new cdk.CfnOutput(this, `Spoke${key}PrivateIp`, {
        value: host.instancePrivateIp,
      });
    });
  }
}
