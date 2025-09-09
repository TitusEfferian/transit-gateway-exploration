import * as cdk from "aws-cdk-lib";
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
import { Construct } from "constructs";

type VpcSpec = { key: string; cidr: string; az: string };

export class TgwExplorationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- 1) Define your hub and spokes (non-overlapping CIDRs) ---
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

    // --- helper to build a single‑AZ, isolated‑only VPC + selection ---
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

    // --- 2) Transit Gateway + 2 TGW route tables (hub/spoke) ---
    const tgw = new CfnTransitGateway(this, "Tgw", {
      // making behavior explicit avoids surprises with the default RT
      defaultRouteTableAssociation: "disable",
      defaultRouteTablePropagation: "disable",
      dnsSupport: "enable",
    });

    const spokeRt = new CfnTransitGatewayRouteTable(this, "TgwRtSpoke", {
      transitGatewayId: tgw.ref,
    });
    const hubRt = new CfnTransitGatewayRouteTable(this, "TgwRtHub", {
      transitGatewayId: tgw.ref,
    });

    // --- 3) Attach HUB, associate to HubRt, propagate to SpokeRt ---
    const hubAtt = new CfnTransitGatewayAttachment(this, "AttHub", {
      transitGatewayId: tgw.ref,
      vpcId: hub.vpc.vpcId,
      subnetIds: hub.iso.subnetIds, // one per AZ
    });
    new CfnTransitGatewayRouteTableAssociation(this, "AssocHub", {
      transitGatewayAttachmentId: hubAtt.ref,
      transitGatewayRouteTableId: hubRt.ref,
    });
    new CfnTransitGatewayRouteTablePropagation(this, "PropHubToSpokes", {
      transitGatewayAttachmentId: hubAtt.ref,
      transitGatewayRouteTableId: spokeRt.ref,
    });

    // --- 4) Attach SPOKES, associate to SpokeRt, propagate to HubRt ---
    const spokeAtts = spokes.map(({ vpc, iso }, idx) => {
      const att = new CfnTransitGatewayAttachment(
        this,
        `Att${spokeSpecs[idx].key}`,
        {
          transitGatewayId: tgw.ref,
          vpcId: vpc.vpcId,
          subnetIds: iso.subnetIds,
        },
      );
      new CfnTransitGatewayRouteTableAssociation(
        this,
        `Assoc${spokeSpecs[idx].key}`,
        {
          transitGatewayAttachmentId: att.ref,
          transitGatewayRouteTableId: spokeRt.ref,
        },
      );
      new CfnTransitGatewayRouteTablePropagation(
        this,
        `Prop${spokeSpecs[idx].key}ToHub`,
        {
          transitGatewayAttachmentId: att.ref,
          transitGatewayRouteTableId: hubRt.ref,
        },
      );
      return { vpc, iso, att };
    });

    // --- 5) One VPC‑side route per VPC: send non‑local to the TGW ---
    // (TGW route tables then allow spoke->hub, hub->spoke, but block spoke->spoke)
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
    spokeAtts.forEach((s, i) =>
      addVpcRouteToTgw(s.iso, spokeSpecs[i].key, s.att),
    );

    // --- helper: add SSM PrivateLink endpoints into a VPC (one per selected subnet/AZ)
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

    // 1) Endpoints in hub and every spoke
    addSsmEndpoints(hub.vpc, hub.iso, "Hub");
    spokes.forEach((s, i) => addSsmEndpoints(s.vpc, s.iso, spokeSpecs[i].key));

    // 2) Security groups: hub allows from all spoke CIDRs; each spoke allows from hub only
    const hubSg = new SecurityGroup(this, "SgHubHost", {
      vpc: hub.vpc,
      allowAllOutbound: true,
    });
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

    const spokeSgs = spokes.map((s, i) => {
      const sg = new SecurityGroup(this, `SgSpoke${spokeSpecs[i].key}`, {
        vpc: s.vpc,
        allowAllOutbound: true,
      });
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
      return sg;
    });

    // 3) Tiny EC2 test instances (AL2023 has python3; SSM perms are added automatically)
    const hubHost = new Instance(this, "HostHub", {
      vpc: hub.vpc,
      vpcSubnets: { subnets: hub.iso.subnets },
      instanceType: new InstanceType("t3.micro"),
      machineImage: MachineImage.latestAmazonLinux2023(),
      securityGroup: hubSg,
      ssmSessionPermissions: true,
    });
    hubHost.addUserData(
      "echo 'hello from HUB' > /home/ec2-user/index.html",
      "nohup python3 -m http.server 8080 --directory /home/ec2-user >/var/log/httpH.log 2>&1 &",
    );

    const spokeHosts = spokes.map((s, i) => {
      const inst = new Instance(this, `Host${spokeSpecs[i].key}`, {
        vpc: s.vpc,
        vpcSubnets: { subnets: s.iso.subnets },
        instanceType: new InstanceType("t3.micro"),
        machineImage: MachineImage.latestAmazonLinux2023(),
        securityGroup: spokeSgs[i],
        ssmSessionPermissions: true,
      });
      inst.addUserData(
        `echo 'hello from SPOKE ${spokeSpecs[i].key}' > /home/ec2-user/index.html`,
        "nohup python3 -m http.server 8080 --directory /home/ec2-user >/var/log/httpS.log 2>&1 &",
      );
      return inst;
    });

    // 4) Helpful outputs
    new cdk.CfnOutput(this, "HubPrivateIp", {
      value: hubHost.instancePrivateIp,
    });
    spokeHosts.forEach((h, i) => {
      new cdk.CfnOutput(this, `Spoke${spokeSpecs[i].key}PrivateIp`, {
        value: h.instancePrivateIp,
      });
    });
  }
}
