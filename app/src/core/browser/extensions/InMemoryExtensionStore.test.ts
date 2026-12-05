import { describeExtensionStoreContract } from './extensionStoreContract';
import { InMemoryExtensionStore } from './InMemoryExtensionStore';

describeExtensionStoreContract('InMemoryExtensionStore', () => ({ store: new InMemoryExtensionStore(), close: () => undefined }));
