const express = require('express');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const validateRequest = require('../../middlewares/validateRequest');
const { ROLES } = require('../../constants/roles');
const {
  createCollectionValidation,
  updateCollectionValidation,
  collectionIdParamValidation,
  listCollectionsValidation,
  listCollectionUsersValidation,
  removeCollectionUserValidation,
  assignCollectionLeadersValidation,
  addCollectionUsersValidation,
} = require('./collection.validation');
const collectionController = require('./collection.controller');

const router = express.Router();

router.use(authenticate);

router.post('/', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), createCollectionValidation, validateRequest, collectionController.createCollection);
router.get('/my', authorize(ROLES.USER, ROLES.PEOPLE_LEADER, ROLES.ADMIN), collectionController.getMyCollections);
router.get('/', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), listCollectionsValidation, validateRequest, collectionController.listCollections);
router.get('/:id', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), collectionIdParamValidation, validateRequest, collectionController.getCollection);
router.patch('/:id', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), updateCollectionValidation, validateRequest, collectionController.updateCollection);
router.get('/:id/deletion-impact', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), collectionIdParamValidation, validateRequest, collectionController.getCollectionDeletionImpact);
router.delete('/:id', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), collectionIdParamValidation, validateRequest, collectionController.deleteCollection);
router.get('/:id/users', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), listCollectionUsersValidation, validateRequest, collectionController.listCollectionUsers);
router.post('/:id/users', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), addCollectionUsersValidation, validateRequest, collectionController.addCollectionUsers);
router.put('/:id/leaders', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), assignCollectionLeadersValidation, validateRequest, collectionController.assignCollectionLeaders);
router.delete('/:id/users/:userId', authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER), removeCollectionUserValidation, validateRequest, collectionController.removeCollectionUser);

module.exports = router;
