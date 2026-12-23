/**
 * The shipping company's writer side, as small as the AWS example needs: a package is registered, then scanned.
 * A scan is INTERACTIVE (a courier's screen waits on it); a registration is NEAR.
 */
import { Schema as S } from "effect"
import { Model, Registry } from "causalog"

export const shipping = Registry.define({
	Shipping: {
		PackageRegistered: {
			payload: { ref: S.String },
			oneFactPer: ["ref"],
			description: "a package's registration by its reference",
		},
		PackageScanned: {
			payload: { at: S.String },
			backlinks: { package: "PackageRegistered" },
			oneFactPer: ["package", "at"],
			description: "a scan of a package at a place",
		},
	},
})

export const { Command, Id } = Model.kit(shipping)

// Facts recorded on the server: each command appends its one event (`packageRegistered`, `packageScanned`).
export const PackageRegistered = Command.record("PackageRegistered", { offline: false })
export const PackageScanned = Command.record("PackageScanned", { offline: false })

export const Shipping = Model.make("Shipping", {
	events: shipping,
	commands: [PackageRegistered, PackageScanned],
	queries: [],
	rules: [],
})

/** The tags whose appends the wake sends at once (its INTERACTIVE queue); the others are NEAR. */
export const interactiveTags = ["PackageScanned"] as const

/** The store's table. */
export const tableName = "shipping_events"
