// https://chatgpt.com/c/68baac95-9354-8327-849d-f48aa433fdbf
import * as cdk from "aws-cdk-lib";
import {
  CfnRoute,
  CfnTransitGateway,
  CfnTransitGatewayAttachment,
  IpAddresses,
  SubnetType,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
// import * as sqs from 'aws-cdk-lib/aws-sqs';

export class TgwExplorationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpcA = new Vpc(this, "VpcA", {
      ipAddresses: IpAddresses.cidr("10.0.0.0/16"),
      availabilityZones: ["ap-northeast-1a"],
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
      subnetConfiguration: [
        {
          cidrMask: 24,
          name: "PrivateSubnet",
          subnetType: SubnetType.PRIVATE_ISOLATED,
        },
      ],
      natGateways: 0,
    });

    const transitGateway = new CfnTransitGateway(this, "TransitGateway", {});

    const attachmentA = new CfnTransitGatewayAttachment(this, "AttachmentA", {
      transitGatewayId: transitGateway.ref,
      vpcId: vpcA.vpcId,
      subnetIds: vpcA.privateSubnets.map((subnet) => subnet.subnetId),
    });

    const attachmentB = new CfnTransitGatewayAttachment(this, "AttachmentB", {
      transitGatewayId: transitGateway.ref,
      vpcId: vpcB.vpcId,
      subnetIds: vpcB.privateSubnets.map((subnet) => subnet.subnetId),
    });

    for (const subnet of vpcA.privateSubnets) {
      const route = new CfnRoute(this, `RouteFromAtoB-${subnet.node.id}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: vpcB.vpcCidrBlock,
        transitGatewayId: transitGateway.ref,
      });
      route.addDependency(attachmentA);
      route.addDependency(attachmentB);
    }

    for (const subnet of vpcB.privateSubnets) {
      const route = new CfnRoute(this, `RouteFromBtoA-${subnet.node.id}`, {
        routeTableId: subnet.routeTable.routeTableId,
        destinationCidrBlock: vpcA.vpcCidrBlock,
        transitGatewayId: transitGateway.ref,
      });
      route.addDependency(attachmentA);
      route.addDependency(attachmentB);
    }
  }
}
