import { fileUpload } from "../middleware/fileUpload";
import { emailField, idField } from "./validators";

const express = require("express");
const { check } = require("express-validator");

const { adminMiddleware } = require("../middleware/authMiddleware");
const adminControllers = require("../controllers/admin-controllers");

const router = express.Router();

router.get("/users", adminMiddleware, adminControllers.getUsers);

router.get(
  "/station-issues",
  adminMiddleware,
  adminControllers.getStationIssues
);

router.post(
  "/users",
  adminMiddleware,
  [
    check("name").not().isEmpty(),
    emailField(),
    check("password").isLength({ min: 6 }),
    check("region").optional().isString(),
    check("role").optional().isIn(["admin", "user"]),
  ],
  adminControllers.createUser
);

router.patch(
  "/users/:userId",
  adminMiddleware,
  fileUpload.single("image"),
  [
    idField("userId"),
    check("name").optional().not().isEmpty(),
    check("region").optional().isString(),
    emailField().optional(),
    check("role").optional().isIn(["admin", "user"]),
    check("status").optional().isIn(["active", "suspended"]),
    check("password").optional().isLength({ min: 6 }),
  ],
  adminControllers.updateUser
);

router.delete(
  "/users/:userId",
  adminMiddleware,
  [idField("userId")],
  adminControllers.deleteUser
);

module.exports = router;
export {};
