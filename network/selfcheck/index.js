'use strict';

// ChainPermit 网络自检链码（cpnetcheck）。
// 仅用于网络模块自测：返回调用者真实 MSP/身份/证书属性，并提供一次写操作以验证背书策略。
// 不属于业务链码，不保存任何业务对象，不参与业务验收闭环。

const shim = require('fabric-shim');
const { ClientIdentity } = shim;

async function whoAmI(stub) {
  const cid = new ClientIdentity(stub);
  return {
    mspId: cid.getMSPID(),
    id: await cid.getID(),
    cpRole: cid.getAttributeValue('cp.role') || '',
    cpSupplierId: cid.getAttributeValue('cp.supplierId') || '',
    hfType: cid.getAttributeValue('hf.Type') || '',
  };
}

const Chaincode = class {
  async Init() {
    return shim.success(Buffer.from('cpnetcheck initialized'));
  }

  async Invoke(stub) {
    const { fcn, params } = stub.getFunctionAndParameters();
    try {
      switch (fcn) {
        case 'WhoAmI':
          return shim.success(Buffer.from(JSON.stringify(await whoAmI(stub))));
        case 'Put': {
          if (params.length !== 2) throw new Error('Put 需要 key 与 value');
          await stub.putState(params[0], Buffer.from(params[1]));
          return shim.success(Buffer.from(JSON.stringify({ key: params[0], value: params[1] })));
        }
        case 'Get': {
          if (params.length !== 1) throw new Error('Get 需要 key');
          const raw = await stub.getState(params[0]);
          return shim.success(raw);
        }
        default:
          throw new Error(`未知方法 ${fcn}`);
      }
    } catch (err) {
      return shim.error(String((err && err.message) || err));
    }
  }
};

shim.start(new Chaincode());
