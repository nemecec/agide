import { settlementContract } from './settlementContract';
for (const sqlite of [false, true]) {
  for (const sqliteBroker of [false, true]) settlementContract(sqlite, sqliteBroker);
}
