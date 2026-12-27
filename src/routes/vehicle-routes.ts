import express from "express";
import { check } from "express-validator";
import { idField } from "./validators";

const router = express.Router();

const vehicleControllers = require("../controllers/vehicle-controllers");

router.post(
    "/add-vehicle",
    [
        check("userId").optional().not().isEmpty(),
        check("name").optional().not().isEmpty(),
        check("connector_type").optional().isArray({ min: 1 }),
        check("connector_type.*").optional().isString().not().isEmpty(),
        check("min_power").optional().not().isEmpty(),
        check("batteryCapacity").optional().isFloat({ min: 0 }).toFloat(),
    ],
    vehicleControllers.addNewVehicle
);

router.patch(
    "/update-vehicle",
    [
        idField("vehicleId"),
        check("userId").optional().not().isEmpty(),
        check("name").optional().not().isEmpty(),
        check("connector_type").optional().isArray({ min: 1 }),
        check("connector_type.*").optional().isString().not().isEmpty(),
        check("min_power").optional().not().isEmpty(),
        check("batteryCapacity").optional().isFloat({ min: 0 }).toFloat(),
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
