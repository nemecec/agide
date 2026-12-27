import { DEFAULT_EDITOR_SETTINGS } from '../../core/editor/settings';
import { fakeMonacoRig, type FakeModel, type FakeMonacoRig } from './fakeMonaco.setup';

/** The text model of Monaco with what the stand-in for the editor calls on a model. */
export interface MonacoTextModel {
  getValue(): string;
  getEOL(): string;
  canUndo(): boolean;
  undo(): void;
  /** The user types at the end of the text; Monaco takes keys that follow each other as one step of undo. */
  typeAtEnd(text: string): void;
  dispose(): void;
}

const part = async (path: string): Promise<any> => import(/* @vite-ignore */ `monaco-editor/${path}.js`);

/**
 * The text model of Monaco itself, built from its common layer. The whole editor does not load in Node; the model does, with its undo
 * stack, its byte order mark and its line ends. Test support only.
 */
export async function loadMonacoTextModels(): Promise<(text: string, language: string) => MonacoTextModel> {
  const [{ TextModel }, { UndoRedoService }, { LanguageService }, { ILanguageService }, registry, { ITreeSitterLibraryService }, { InstantiationService }, { ServiceCollection }] = await Promise.all([
    part('editor/common/model/textModel'),
    part('platform/undoRedo/common/undoRedoService'),
    part('editor/common/services/languageService'),
    part('editor/common/languages/language'),
    part('editor/common/languages/languageConfigurationRegistry'),
    part('editor/common/services/treeSitter/treeSitterLibraryService'),
    part('platform/instantiation/common/instantiationService'),
    part('platform/instantiation/common/serviceCollection'),
  ]);
  const languages = new LanguageService();
  const configurations = new registry.LanguageConfigurationService({ onDidChangeConfiguration: () => ({ dispose: () => undefined }), getValue: () => undefined }, languages);
  const services = new InstantiationService(
    new ServiceCollection([ILanguageService, languages], [registry.ILanguageConfigurationService, configurations], [ITreeSitterLibraryService, { supportsLanguage: () => false }]),
  );
  const undoRedo = new UndoRedoService(undefined, undefined);
  return (text, language) => {
    const model = new TextModel(text, language, TextModel.DEFAULT_CREATION_OPTIONS, null, undoRedo, languages, configurations, services);
    return Object.assign(model, {
      onChange: (listener: () => void) => model.onDidChangeContent(listener),
      typeAtEnd: (typed: string) => {
        const { endLineNumber, endColumn } = model.getFullModelRange();
        model.pushEditOperations([], [{ range: { startLineNumber: endLineNumber, startColumn: endColumn, endLineNumber, endColumn }, text: typed }], () => null);
      },
    });
  };
}

/** The rig of the stand-ins with the text models of Monaco in it. */
export function monacoTextRig(create: (text: string, language: string) => MonacoTextModel): Omit<FakeMonacoRig, 'models'> & { readonly models: MonacoTextModel[] } {
  const rig = fakeMonacoRig(DEFAULT_EDITOR_SETTINGS, (text, language) => create(text, language) as unknown as FakeModel);
  return { ...rig, models: rig.models as unknown as MonacoTextModel[] };
}
