const path = require('path');
const express = require('express');
const multer = require('multer');
const authenticate = require('../../middlewares/authenticate');
const authorize = require('../../middlewares/authorize');
const ApiError = require('../../utils/ApiError');
const { ROLES } = require('../../constants/roles');
const excelController = require('./excel.controller');

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext !== '.xlsx' || (file.mimetype && file.mimetype !== XLSX_MIME && file.mimetype !== 'application/octet-stream')) {
      return cb(ApiError.badRequest('Only genuine .xlsx Excel workbooks are accepted'));
    }
    return cb(null, true);
  },
});

const router = express.Router();

router.use(authenticate);
router.use(authorize(ROLES.ADMIN, ROLES.PEOPLE_LEADER));

router.get('/templates/:entity', excelController.downloadTemplate);
router.get('/export/:entity', excelController.exportEntity);
router.post('/import/:entity/preview', upload.single('file'), excelController.previewImport);
router.post('/import/:entity/commit', upload.single('file'), excelController.commitImport);

module.exports = router;

