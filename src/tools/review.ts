import * as path from 'node:path';
import * as fs from 'node:fs';
import { z } from 'zod';
import { ToolRunner } from '../runner.js';
import { parseGeneratedAst } from '../parsers/ast.js';
import {
  evaluateAstRules,
  evaluateSourceTextRules,
  parseVerilatorOutput,
  computeReviewSummary,
} from '../rules/engine.js';
import { ReviewViolation } from '../parsers/types.js';

export const rtlReviewSchema = z.object({
  verilog_sources: z
    .array(z.string())
    .min(1)
    .describe('List of Verilog/SystemVerilog source files to review'),
  top_module: z
    .string()
    .optional()
    .describe('Top module name for AST hierarchy analysis'),
  ruleset: z
    .enum(['strict', 'standard', 'relaxed'])
    .optional()
    .default('standard')
    .describe('Rule severity enforcement level (default: standard)'),
  include_info: z
    .boolean()
    .optional()
    .default(false)
    .describe('Whether to include info-level violations (e.g. unused signals)'),
  cwd: z.string().optional().describe('Optional working directory'),
});

export async function handleRtlReview(
  runner: ToolRunner,
  args: z.infer<typeof rtlReviewSchema>
) {
  const baseCwd = path.resolve(args.cwd || process.cwd());
  const sourceFilesMap = new Map<string, string>();
  let linesAnalyzed = 0;

  for (const src of args.verilog_sources) {
    const fullPath = path.isAbsolute(src) ? src : path.join(baseCwd, src);
    if (fs.existsSync(fullPath)) {
      try {
        const content = fs.readFileSync(fullPath, 'utf-8');
        sourceFilesMap.set(src, content);
        sourceFilesMap.set(fullPath, content);
        linesAnalyzed += content.split('\n').length;
      } catch {
        // Continue if reading fails
      }
    }
  }

  // 1. Generate the AST supported by the active Verilator toolchain
  const astRes = await runner.generateAst(args.verilog_sources, {
    topModule: args.top_module,
    cwd: args.cwd,
  });

  // 2. Run semantic linting
  let compilerViolations: ReviewViolation[];
  try {
    const lintOutput = await runner.runLint(args.verilog_sources, {
      topModule: args.top_module,
      cwd: args.cwd,
    });
    compilerViolations = parseVerilatorOutput(lintOutput);
  } catch (err) {
    compilerViolations = [{
      ruleId: 'LINT_ERROR', severity: 'error', file: args.verilog_sources[0], line: 1,
      message: String(err), fixSuggestion: 'Resolve lint execution errors before interpreting this review.',
    }];
  }

  // Source-text rules (no AST needed). Dedupe against compiler findings so
  // the CASE_DEFAULT_MISSING fallback never double-reports one case block.
  const textSources = args.verilog_sources
    .map((src) => {
      const fullPath = path.isAbsolute(src) ? src : path.join(baseCwd, src);
      const content = sourceFilesMap.get(src) ?? sourceFilesMap.get(fullPath);
      return content === undefined ? null : { file: src, content };
    })
    .filter((s): s is { file: string; content: string } => s !== null);
  const textViolations = evaluateSourceTextRules(textSources).filter(
    (tv) =>
      !compilerViolations.some(
        (cv) => cv.ruleId === tv.ruleId && cv.file === tv.file && cv.line === tv.line
      )
  );

  let astViolations: ReviewViolation[] = [];
  let metrics = {
    modulesAnalyzed: 0,
    alwaysBlocksAnalyzed: 0,
    sequentialBlocks: 0,
    combinationalBlocks: 0,
    linesAnalyzed,
  };

  try {
    const parsedAst = parseGeneratedAst(astRes, sourceFilesMap);
    const evalRes = evaluateAstRules(parsedAst);
    astViolations = evalRes.violations;
    metrics = { ...evalRes.metrics, linesAnalyzed };
  } catch (error) {
    astViolations.push({
      ruleId: 'SYNTAX_OR_PARSE_ERROR',
      severity: 'error',
      file: args.verilog_sources[0] || 'unknown',
      line: 1,
      message: `Failed to generate or parse Verilator AST: ${error instanceof Error ? error.message : String(error)}`,
      fixSuggestion: 'Check the source syntax, referenced modules, and Verilator AST support.',
    });
  }

  const summary = computeReviewSummary(
    astViolations,
    [...compilerViolations, ...textViolations],
    metrics,
    {
      ruleset: args.ruleset,
      includeInfo: args.include_info,
    }
  );

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(summary, null, 2),
      },
    ],
  };
}
