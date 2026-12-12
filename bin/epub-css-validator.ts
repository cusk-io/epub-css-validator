#!/usr/bin/env node

/**
 * EPUB CSS Validator - CLI Entry Point
 *
 * Copyright (C) 2026 Jeff Spiers
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program uses CSS validation rules from Calibre (https://calibre-ebook.com/),
 * which is licensed under the GNU General Public License v3.
 * Calibre Copyright (C) 2023 Kovid Goyal <kovidgoyal.net>
 *
 * See LICENSE file for the full text of the GNU General Public License.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import path from 'path';
import stylelint from 'stylelint';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import {
  validateCSS,
  validateEPUB,
  updateConfig,
  getCachedConfigInfo,
  formatJSON,
  formatJUnitReport,
  findPackageRoot,
  CALIBRE_CONFIG_REF,
  type ValidationOptions,
  type ValidationResult
} from '../lib/core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Read version from package.json. Resolve the package root by searching rather
// than assuming a depth, so this works from both `dist/bin` and `bin`.
let version = '0.0.0';
try {
  const packageJsonPath = path.join(findPackageRoot(__dirname), 'package.json');
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'));
  if (typeof packageJson.version === 'string') {
    version = packageJson.version;
  }
} catch {
  // Fall back to a placeholder rather than failing the CLI outright
}

const program = new Command();

program
  .name('epub-css-validator')
  .description('Validate CSS in EPUB files using Calibre\'s stylelint rules')
  .version(version);

program
  .argument('[files...]', 'CSS files, directories, or EPUB files to validate')
  .option('-f, --format <format>', 'Output format: text, json, junit', 'text')
  .option('-u, --update-config', 'Update Calibre\'s stylelint config from GitHub')
  .option('-c, --config <path>', 'Use custom stylelint config file')
  .option('-v, --verbose', 'Verbose output')
  .option('--cache-info', 'Show cached Calibre config information')
  .action(async (files: string[], options: ValidationOptions & { updateConfig?: boolean; cacheInfo?: boolean }) => {
    try {
      // Handle --update-config flag
      if (options.updateConfig) {
        console.log(chalk.blue(`Updating Calibre stylelint config (${CALIBRE_CONFIG_REF})...`));
        await updateConfig();
        console.log(chalk.green('✓ Config updated successfully'));
        return;
      }

      // Handle --cache-info flag
      if (options.cacheInfo) {
        const info = await getCachedConfigInfo();
        if (info) {
          console.log(chalk.blue('Cached Calibre Config:'));
          console.log(`  Version: ${chalk.yellow(info.version)}`);
          console.log(`  Cached: ${chalk.yellow(info.cachedAt)}`);
          console.log(`  Path: ${chalk.yellow(info.path)}`);
        } else {
          console.log(chalk.yellow('No cached config found. Run --update-config to fetch it.'));
        }
        return;
      }

      // Validate files
      if (!files || files.length === 0) {
        console.error(chalk.red('Error: No files specified'));
        program.help();
        return;
      }

      const format = (options.format || 'text') as string;
      if (!['text', 'json', 'junit'].includes(format)) {
        console.error(chalk.red(`Error: Unknown format "${format}". Use text, json or junit.`));
        process.exit(1);
      }

      // Machine-readable formats own stdout; progress goes to stderr so the
      // output can be piped straight into a parser or CI report.
      const machineReadable = format !== 'text';
      const progress = machineReadable ? console.error : console.log;

      let totalErrors = 0;
      let totalWarnings = 0;
      const entries: Array<{ name: string; result: ValidationResult }> = [];
      const allResults: stylelint.LintResult[] = [];

      for (const file of files) {
        const filePath = path.resolve(file);
        const ext = path.extname(filePath).toLowerCase();

        if (ext === '.epub') {
          progress(chalk.blue(`Validating EPUB: ${file}`));
          const result = await validateEPUB(filePath, options);
          entries.push({ name: file, result });
          totalErrors += result.totalErrors;
          totalWarnings += result.totalWarnings;
          if (result.results) {
            allResults.push(...result.results);
          }
          // Display EPUB errors if any
          if (!machineReadable && (result.totalErrors > 0 || result.totalWarnings > 0)) {
            displayErrors(result.results, filePath);
          }
        } else if (ext === '.css') {
          progress(chalk.blue(`Validating CSS: ${file}`));
          const result = await validateCSS(filePath, options);
          entries.push({ name: file, result });
          totalErrors += result.totalErrors;
          totalWarnings += result.totalWarnings;
          if (result.results) {
            allResults.push(...result.results);
          }
          // Display CSS errors if any
          if (!machineReadable && (result.totalErrors > 0 || result.totalWarnings > 0)) {
            displayErrors(result.results, filePath);
          }
        } else {
          progress(chalk.yellow(`Skipping ${file} (not a CSS or EPUB file)`));
        }
      }

      if (format === 'json') {
        process.stdout.write(formatJSON({ totalErrors, totalWarnings, results: allResults }) + '\n');
      } else if (format === 'junit') {
        process.stdout.write(formatJUnitReport(entries) + '\n');
      } else {
        // Summary
        console.log();
        if (totalErrors === 0 && totalWarnings === 0) {
          console.log(chalk.green('✓ No CSS errors or warnings found'));
        } else {
          if (totalErrors > 0) {
            console.log(chalk.red(`✗ ${totalErrors} error(s)`));
          }
          if (totalWarnings > 0) {
            console.log(chalk.yellow(`⚠ ${totalWarnings} warning(s)`));
          }
        }
      }

      // Exit with error code if there are errors
      process.exit(totalErrors > 0 ? 1 : 0);

    } catch (error) {
      console.error(chalk.red(`Error: ${(error as Error).message}`));
      if (options.verbose) {
        console.error((error as Error).stack);
      }
      process.exit(1);
    }
  });

/**
 * Display validation errors to console
 */
function displayErrors(results: stylelint.LintResult[] | undefined, filePath: string): void {
  if (!results || results.length === 0) {
    return;
  }

  for (const result of results) {
    if (!result.warnings || result.warnings.length === 0) {
      continue;
    }

    console.log(result.source || filePath);
    result.warnings.forEach((warning: stylelint.Warning) => {
      // Filter out "Unknown rule" warnings (deprecated rules in Calibre's config)
      if (warning.text.includes('Unknown rule')) {
        return;
      }
      const severity = warning.severity === 'error' ? '✖' : '⚠';
      console.log(`  ${warning.line}:${warning.column}  ${severity}  ${warning.text}  ${warning.rule}`);
    });
  }
}

program.parse();
