import * as shim from 'fabric-shim';
import { AuthorizationAPI, ContractError, valid } from './generated/chainpermit';
import { Context, authenticate } from './context';
import { CreateGrant, RevokeGrant, ApprovePlan, IssuePermit, RevokePermit } from './authorization';
import { QueryGrant, QueryApproval, QueryPermit, QueryHistory, ListRecords } from './queries';
import { RegisterEvidence, QueryEvidence, ListEvidence } from './evidence';

import {
  ConsumptionAPI, ConsumePermitAndCreateOrder, ConfirmOrder, QueryOrder, QueryExecution, QueryExecutionById,
} from './consumption';

type API = AuthorizationAPI & ConsumptionAPI;
// Only explicitly registered transactions are callable.
export const transactions = {
  CreateGrant, RevokeGrant, ApprovePlan, IssuePermit, RevokePermit,
  QueryGrant, QueryApproval, QueryPermit, QueryHistory, ListRecords,
  RegisterEvidence, QueryEvidence, ListEvidence,
  ConsumePermitAndCreateOrder, ConfirmOrder, QueryOrder, QueryExecution, QueryExecutionById,
} satisfies { [K in keyof API]: (ctx: Context, input: unknown) => Promise<API[K][1]> };

export class ChainPermit implements shim.ChaincodeInterface {
  async Init() { return shim.success(Buffer.from('{}')); }

  async Invoke(stub: shim.ChaincodeStub) {
    try {
      const { fcn, params } = stub.getFunctionAndParameters();
      valid(Object.hasOwn(transactions, fcn) && params.length === 1, 'expected transaction and one JSON argument');
      let input: unknown;
      try { input = JSON.parse(params[0]); }
      catch { throw new ContractError('INVALID_ARGUMENT', 'malformed JSON'); }
      const ctx = new Context(stub, authenticate(new shim.ClientIdentity(stub)));
      const data = await transactions[fcn as keyof typeof transactions](ctx, input);
      return shim.success(Buffer.from(JSON.stringify(data)));
    } catch (err) {
      if (err instanceof ContractError) return shim.error(err.message);
      console.error('ChainPermit invocation failed', stub.getTxID(), (err as Error)?.name);
      return shim.error('CP_ERROR:INTERNAL_ERROR:chaincode invocation failed');
    }
  }
}

if (require.main === module) shim.start(new ChainPermit());
