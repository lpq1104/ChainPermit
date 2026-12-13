import { orgSettings } from '../dist/src/profile.js';
const settings = orgSettings({ ORGS_NETWORK_DIR: process.argv[2] || '../../network' });
console.log(
  '5号 public mapping OK',
  settings.ORGS_MSP_ID,
  settings.CHANNEL_NAME,
  settings.CHAINCODE_NAME,
  settings.ORGS_PEER_ALIAS,
);
