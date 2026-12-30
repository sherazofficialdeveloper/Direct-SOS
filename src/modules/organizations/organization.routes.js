const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { ROLES } = require('../../constants/roles');
const organizationController = require('./organization.controller');
const {
  orgIdParamValidation,
  createOrganizationValidation,
  updateOrganizationValidation,
  updateOrganizationStatusValidation,
  updateOrganizationFeaturesValidation,
  bulkUpdateOrganizationFeaturesValidation,
} = require('./organization.validation');

const router = express.Router();

router.get('/public', organizationController.listPublicOrganizations);
router.get('/lookup', organizationController.lookupPublicOrganization);

router.use(authenticate);

router.get('/mine', organizationController.getMyOrganization);
router.get('/feature-status', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), organizationController.getOrganizationFeatureStatus);
router.patch('/features/bulk', authorize(ROLES.ADMIN), bulkUpdateOrganizationFeaturesValidation, validateRequest, organizationController.bulkUpdateOrganizationFeatures);
router.get('/unassigned-summary', authorize(ROLES.ADMIN), organizationController.getUnassignedSummary);
router.get('/', authorize(ROLES.ADMIN), organizationController.listOrganizations);
router.post('/', authorize(ROLES.ADMIN), createOrganizationValidation, validateRequest, organizationController.createOrganization);
router.get('/:id', orgIdParamValidation, validateRequest, organizationController.getOrganization);
router.patch('/:id', authorize(ROLES.ADMIN), updateOrganizationValidation, validateRequest, organizationController.updateOrganization);
router.patch('/:id/status', authorize(ROLES.ADMIN), updateOrganizationStatusValidation, validateRequest, organizationController.setOrganizationStatus);
router.patch('/:id/features', authorize(ROLES.ADMIN), updateOrganizationFeaturesValidation, validateRequest, organizationController.updateOrganizationFeatures);
router.delete('/:id', authorize(ROLES.ADMIN), orgIdParamValidation, validateRequest, organizationController.deleteOrganization);

module.exports = router;

