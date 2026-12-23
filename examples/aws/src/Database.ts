/**
 * The network and the database, as Alchemy resources: a VPC with private subnets and one NAT gateway, an Aurora PostgreSQL cluster in
 * them, and two security groups (the writer's, and the database's, which lets the writer in on 5432). The stack and
 * the writer's construction phase both yield these: a logical id names one resource, so both get the same ones.
 */
import * as AWS from "@alchemy.run/aws"
import { Effect } from "effect"

export const Database = Effect.gen(function* () {
	// One NAT gateway: the writer runs in the private subnets and reaches SQS and Secrets Manager through it.
	const network = yield* AWS.EC2.Network("ShippingNetwork", {
		cidrBlock: "10.42.0.0/16",
		availabilityZones: 2,
		nat: "single",
	})
	const writer = yield* AWS.EC2.SecurityGroup("WriterSecurityGroup", {
		vpcId: network.vpcId,
		description: "The writer function",
		egress: [{ ipProtocol: "-1", cidrIpv4: "0.0.0.0/0" }],
	})
	const database = yield* AWS.EC2.SecurityGroup("DatabaseSecurityGroup", {
		vpcId: network.vpcId,
		description: "The events database: Postgres from the writer only",
		ingress: [{ ipProtocol: "tcp", fromPort: 5432, toPort: 5432, referencedGroupId: writer.groupId }],
	})
	const events = yield* AWS.RDS.Aurora("Events", {
		databaseName: "shipping",
		subnetIds: network.privateSubnetIds,
		securityGroupIds: [database.groupId],
	})
	return { network, writer, events }
})
