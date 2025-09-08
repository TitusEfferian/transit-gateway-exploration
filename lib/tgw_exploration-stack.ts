// https://chatgpt.com/c/68baac95-9354-8327-849d-f48aa433fdbf
import * as cdk from "aws-cdk-lib";
import {
  CfnRoute,
  CfnTransitGateway,
  CfnTransitGatewayAttachment,
  Instance,
  InstanceType,
  InterfaceVpcEndpointAwsService,
  IpAddresses,
  MachineImage,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";

export class TgwExplorationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpcA = new Vpc(this, "VpcA", {
      ipAddresses: IpAddresses.cidr("10.0.0.0/16"),
      availabilityZones: ["ap-northeast-1a"],
      vpcName: "MyVPCA",
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: "PrivateSubnet",
          subnetType: SubnetType.PRIVATE_ISOLATED,
        },
      ],
      natGateways: 0,
    });

    const vpcB = new Vpc(this, "VpcB", {
      ipAddresses: IpAddresses.cidr("10.1.0.0/16"),
      availabilityZones: ["ap-northeast-1c"],
      vpcName: "MyVPCB",
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: "PrivateSubnet",
          subnetType: SubnetType.PRIVATE_ISOLATED,
        },
      ],
      natGateways: 0,
    });

    const transitGateway = new CfnTransitGateway(this, "TransitGateway", {
      description: "Transit Gateway",
      tags: [{ key: "Name", value: "MyTransitGateway" }],
    });

    const isoA = vpcA.selectSubnets({
      subnetType: SubnetType.PRIVATE_ISOLATED,
      onePerAz: true,
    });
    const isoB = vpcB.selectSubnets({
      subnetType: SubnetType.PRIVATE_ISOLATED,
      onePerAz: true,
    });

    const attachmentA = new CfnTransitGatewayAttachment(this, "AttachmentA", {
      transitGatewayId: transitGateway.ref,
      vpcId: vpcA.vpcId,
      subnetIds: isoA.subnetIds,
    });

    const attachmentB = new CfnTransitGatewayAttachment(this, "AttachmentB", {
      transitGatewayId: transitGateway.ref,
      vpcId: vpcB.vpcId,
      subnetIds: isoB.subnetIds,
    });

    for (const subnet of isoA.subnets) {
      const route = new CfnRoute(this, `RouteFromAtoB-${subnet.node.id}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: vpcB.vpcCidrBlock,
        transitGatewayId: transitGateway.ref,
      });
      route.addDependency(attachmentA);
      route.addDependency(attachmentB);
    }

    for (const subnet of isoB.subnets) {
      const route = new CfnRoute(this, `RouteFromBtoA-${subnet.node.id}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: vpcA.vpcCidrBlock,
        transitGatewayId: transitGateway.ref,
      });
      route.addDependency(attachmentA);
      route.addDependency(attachmentB);
    }

    // 1) Systems Manager interface endpoints (private access to SSM)
    for (const [vpc, sel, label] of [
      [vpcA, isoA, "A"],
      [vpcB, isoB, "B"],
    ] as const) {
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
    }
    // 2) Security groups: allow 8080 + ICMP only from the peer VPC CIDR
    const sgA = new SecurityGroup(this, "SgHostA", {
      vpc: vpcA,
      allowAllOutbound: true,
    });
    sgA.addIngressRule(
      Peer.ipv4(vpcB.vpcCidrBlock),
      Port.tcp(8080),
      "HTTP from VPC B",
    );
    sgA.addIngressRule(
      Peer.ipv4(vpcB.vpcCidrBlock),
      Port.icmpPing(),
      "ICMP from VPC B",
    );

    const sgB = new SecurityGroup(this, "SgHostB", {
      vpc: vpcB,
      allowAllOutbound: true,
    });
    sgB.addIngressRule(
      Peer.ipv4(vpcA.vpcCidrBlock),
      Port.tcp(8080),
      "HTTP from VPC A",
    );
    sgB.addIngressRule(
      Peer.ipv4(vpcA.vpcCidrBlock),
      Port.icmpPing(),
      "ICMP from VPC A",
    );

    // 3) Two small test instances with SSM session permissions
    const hostA = new Instance(this, "HostA", {
      vpc: vpcA,
      vpcSubnets: { subnets: isoA.subnets }, // your isolated AZ selection
      instanceType: new InstanceType("t3.micro"),
      machineImage: MachineImage.latestAmazonLinux2023(),
      securityGroup: sgA,
      ssmSessionPermissions: true, // attaches AmazonSSMManagedInstanceCore
    });

    const hostB = new Instance(this, "HostB", {
      vpc: vpcB,
      vpcSubnets: { subnets: isoB.subnets },
      instanceType: new InstanceType("t3.micro"),
      machineImage: MachineImage.latestAmazonLinux2023(),
      securityGroup: sgB,
      ssmSessionPermissions: true,
    });

    // 4) Start a tiny HTTP server on port 8080 (no package installs required)
    hostA.addUserData(
      "echo 'hello from VPC A' > /home/ec2-user/index.html",
      "nohup python3 -m http.server 8080 --directory /home/ec2-user >/var/log/httpA.log 2>&1 &",
    );
    hostB.addUserData(
      "echo 'hello from VPC B' > /home/ec2-user/index.html",
      "nohup python3 -m http.server 8080 --directory /home/ec2-user >/var/log/httpB.log 2>&1 &",
    );

    // 5) Outputs
    new cdk.CfnOutput(this, "HostA-PrivateIp", {
      value: hostA.instancePrivateIp,
    });
    new cdk.CfnOutput(this, "HostB-PrivateIp", {
      value: hostB.instancePrivateIp,
    });
  }
}
