const list = [
  require('./instagram'),
  require('./tiktok'),
  require('./x'),
  require('./bluesky'),
  require('./truthsocial'),
];

const byId = Object.fromEntries(list.map((p) => [p.id, p]));

module.exports = { list, byId };
