import { readOfflinePacket, explainReceipt } from './desk/inspection.js';
import { CollectionDesk } from './desk/desk.js';
import { createDeskServer } from './desk/server.js';
import { verifyReceipt } from './custody/receipt.js';
import { decodeSurvey } from './protocol/survey.js';
import { MAX_PACKET, integer } from './protocol/format.js';

function loadKey(): Buffer {
  const hex = process.env.DESK_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('DESK_KEY must contain 32 bytes in hexadecimal');
  }
  return Buffer.from(hex, 'hex');
}

async function run(args: string[]): Promise<void> {
  switch (args[0] ?? 'serve') {
    case 'serve': {
      if (args.length > 1) {
        throw new Error('Usage: npm start -- serve');
      }
      const path = process.env.DESK_DATABASE ?? 'collection.sqlite';
      const port = integer(Number(process.env.DESK_PORT ?? '8080'), 'port', 0, 65_535);
      const desk = new CollectionDesk(path, loadKey());
      const server = createDeskServer(desk);
      server.once('error', error => {
        desk.close();
        console.error(error.message);
        process.exitCode = 1;
      });
      const stop = () => server.close(() => desk.close());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        if (address && typeof address !== 'string') {
          console.log(`Collection desk listening on http://127.0.0.1:${address.port}`);
        }
      });
      return;
    }
    case 'verify': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- verify RECEIPT');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1], MAX_PACKET + 32), loadKey());
      console.log(JSON.stringify(receipt, null, 2));
      return;
    }
    case 'inspect-survey': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- inspect-survey SURVEY');
      }
      const survey = decodeSurvey(await readOfflinePacket(args[1], MAX_PACKET));
      console.log(JSON.stringify(survey, null, 2));
      return;
    }
    case 'check-pair': {
      if (args.length < 4) {
        throw new Error('Usage: npm start -- check-pair RECEIPT ARRIVAL RETURN [WITNESS ...]');
      }
      const receipt = verifyReceipt(await readOfflinePacket(args[1], MAX_PACKET + 32), loadKey());
      const arrival = decodeSurvey(await readOfflinePacket(args[2], MAX_PACKET));
      const returned = decodeSurvey(await readOfflinePacket(args[3], MAX_PACKET));
      const extra = [];
      for (const path of args.slice(4)) {
        extra.push(decodeSurvey(await readOfflinePacket(path, MAX_PACKET)));
      }
      const result = explainReceipt(receipt, arrival, returned, extra);
      console.log(JSON.stringify({
        ...result,
        references: receipt.entries.map(entry => ({
          zone: entry.zone,
          metric: entry.metric,
          delta: entry.delta,
          reference: entry.reference,
        })),
      }, null, 2));
      if (!result.consistent) {
        process.exitCode = 2;
      }
      return;
    }
    case 'basis': {
      if (args.length !== 2) {
        throw new Error('Usage: npm start -- basis SURVEY_ID');
      }
      // 只读查询当时的判断依据；签名密钥不参与读取，用占位 32 字节满足构造校验。
      const path = process.env.DESK_DATABASE ?? 'collection.sqlite';
      const desk = new CollectionDesk(path, Buffer.alloc(32));
      try {
        console.log(JSON.stringify(desk.conservation.get(args[1]), null, 2));
      } finally {
        desk.close();
      }
      return;
    }
    default:
      throw new Error('Usage: npm start -- serve | verify RECEIPT | inspect-survey SURVEY | check-pair RECEIPT ARRIVAL RETURN [WITNESS ...] | basis SURVEY_ID');
  }
}

void run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
