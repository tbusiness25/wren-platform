'use strict';
module.exports = function yesNo(req, res, next) {
  const status = res.status.bind(res);
  res.status = (code) => (code === 403 ? { json: () => { res.setHeader('Cache-Control', 'no-store'); return status(200).json({ access: false }); } } : status(code));
  next();
};
