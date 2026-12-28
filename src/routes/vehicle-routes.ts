import express from "express";
import { check } from "express-validator";
import { connectorTypeField, idField, numberField } from "./validators";

const router = express.Router();

const vehicleControllers = require("../controllers/vehicle-controllers");

// A new car needs a name, plugs and a power. A change needs only what it changes.
const carFields = (isNew: boolean) => [
    check("name").isString().trim().notEmpty().optional(!isNew),
    check("connector_type").isArray({ min: 1 }).optional(!isNew),
    connectorTypeField("connector_type.*"),
    numberField("min_power", 0, 1000).optional(!isNew),
    numberField("batteryCapacity", 0, 1000).optional(),
    numberField("batteryPercent", 0, 100).optional(),
];

router.post(
    "/add-vehicle",
    [check("userId").optional().not().isEmpty(), ...carFields(true)],
    vehicleControllers.addNewVehicle
);

router.patch(
    "/update-vehicle",
    [
        idField("vehicleId"),
        check("userId").optional().not().isEmpty(),
        ...carFields(false),
    ],
    vehicleControllers.updateVehicle
);

router.patch(
    "/set-active-vehicle",
    [
        idField("vehicleId"),
        check("userId").optional().not().isEmpty(),
        check("active").optional().isBoolean().toBoolean(),
    ],
    vehicleControllers.setActiveVehicle
);

router.delete(
    "/delete-vehicle",
    [idField("vehicleId"), check("userId").optional().not().isEmpty()],
    vehicleControllers.deleteVehicle
);

router.get(
    "/:vehicleId",
    [idField("vehicleId")],
    vehicleControllers.getVehicleById
);

router.get("/", vehicleControllers.getVehicles);

module.exports = router;
