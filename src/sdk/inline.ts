// Inline generation for the @grafana/assistant SDK (useInlineAssistant,
// AITextArea, AITextInput in Grafana and other plugins). The SDK looks up a
// factory on window; we register it when the plugin is preloaded.

// The SDK's own types, so a part of its contract that is missing here fails the type check.
import type {
  InlineAssistant,
  InlineAssistantConfig,
  InlineAssistantFactory,
  InlineAssistantPromptOptions,
} from '@grafana/assistant';
import { runAgent, ToolResult } from '../assistant/agent';
import { streamCompletion } from '../assistant/backendClient';
import type { ClientTool } from '../assistant/clientTools';

const FACTORY_KEY = '__grafanaAssistantInlineFactory__';
const INITIALIZER_KEY = '__grafanaAssistantInlineInitializer__';

type SdkTool = NonNullable<InlineAssistantPromptOptions['tools']>[number];

const DEFAULT_SYSTEM =
  'You are the Grafana Assistant generating text inline in a Grafana form. Return only the requested content: no preamble, no quotes, no Markdown fences unless asked. Match the language of the request.';

function toClientTool(t: SdkTool): ClientTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema ?? { type: 'object', properties: {} },
      },
    },
    run: async (args, signal): Promise<ToolResult> => {
      try {
        const out = await t.invoke(args, { signal } as Parameters<SdkTool['invoke']>[1]);
        return { text: typeof out === 'string' ? out : JSON.stringify(out), isError: false };
      } catch (e) {
        return { text: e instanceof Error ? e.message : String(e), isError: true };
      }
    },
  };
}

/** The SDK has levels above ours; they get our highest. */
function effortOf(level: InlineAssistantConfig['reasoningLevel']): string {
  return level === 'xhigh' || level === 'max' ? 'high' : (level ?? 'none');
}

/**
 * Creates an inline assistant for one caller (origin). `config.weak` (use a
 * smaller model) has no counterpart here: the admin's default model answers.
 */
export function createInlineAssistant(_origin: string, config: InlineAssistantConfig = {}): InlineAssistant {
  let controller: AbortController | null = null;
  return {
    async sendPrompt(options) {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const tools = (options.tools ?? []).map(toClientTool);
      let emitted = '';
      let step = 0;
      try {
        options.onStart?.();
        const result = await runAgent(
          [{ role: 'user', content: options.prompt }],
          {
            complete: (messages, onUpdate, signal, opts) => {
              step++;
              // The last step the caller allows has no tools, so it ends in an answer.
              const last = opts?.noTools || (config.maxSteps !== undefined && step >= config.maxSteps);
              return streamCompletion(
                {
                  effort: effortOf(config.reasoningLevel),
                  maxTokens: config.maxTokens,
                  messages: [{ role: 'system', content: options.systemPrompt ?? DEFAULT_SYSTEM }, ...messages],
                  tools: last ? undefined : tools.map((t) => t.definition),
                },
                (turn) => {
                  // Stream only the final text (tool rounds have no content).
                  if (turn.content.startsWith(emitted) && turn.content.length > emitted.length) {
                    options.onDelta?.(turn.content.slice(emitted.length));
                    emitted = turn.content;
                  }
                  onUpdate(turn);
                },
                signal
              );
            },
            callTool: async (name, args, signal) =>
              tools.find((t) => t.definition.function.name === name)?.run(args, signal) ?? {
                text: `Unknown tool ${name}`,
                isError: true,
              },
          },
          () => {},
          current.signal
        );
        const last = [...result.added].reverse().find((m) => m.role === 'assistant' && m.content);
        options.onComplete?.(last && typeof last.content === 'string' ? last.content : emitted);
      } catch (e) {
        if (!current.signal.aborted) {
          options.onError?.(e instanceof Error ? e : new Error(String(e)));
        }
      }
    },
    cancel() {
      controller?.abort();
    },
    dispose() {
      controller?.abort();
      controller = null;
    },
  };
}

/** Registers the factory/initializer globals the SDK uses. Safe to call more than once. */
export function registerInlineAssistant() {
  const w = window as unknown as Record<string, unknown>;
  const factory: InlineAssistantFactory = async (origin, config) => createInlineAssistant(origin, config);
  if (!w[FACTORY_KEY]) {
    w[FACTORY_KEY] = factory;
  }
  if (!w[INITIALIZER_KEY]) {
    w[INITIALIZER_KEY] = async () => {
      if (!w[FACTORY_KEY]) {
        w[FACTORY_KEY] = factory;
      }
    };
  }
}
