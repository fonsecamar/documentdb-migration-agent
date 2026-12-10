/**
 * Logger Utility
 * Provides centralized logging for the extension
 */

import * as vscode from 'vscode';

export enum LogLevel {
    DEBUG = 0,
    INFO = 1,
    WARN = 2,
    ERROR = 3
}

export type LogCallback = (level: LogLevel, message: string) => void;

export class Logger {
    private static instance: Logger;
    private outputChannel: vscode.OutputChannel;
    private logLevel: LogLevel = LogLevel.INFO;
    private logCallbacks: LogCallback[] = [];

    constructor(channelName?: string) {
        this.outputChannel = vscode.window.createOutputChannel(channelName || 'DocumentDB Migrator');
    }

    /**
     * Get singleton instance
     */
    public static getInstance(): Logger {
        if (!Logger.instance) {
            Logger.instance = new Logger();
        }
        return Logger.instance;
    }

    /**
     * Set log level
     */
    public setLogLevel(level: LogLevel): void {
        this.logLevel = level;
    }

    /**
     * Log debug message
     */
    public debug(message: string, ...args: unknown[]): void {
        this.log(LogLevel.DEBUG, message, ...args);
    }

    /**
     * Log info message
     */
    public info(message: string, ...args: unknown[]): void {
        this.log(LogLevel.INFO, message, ...args);
    }

    /**
     * Log warning message
     */
    public warn(message: string, ...args: unknown[]): void {
        this.log(LogLevel.WARN, message, ...args);
    }

    /**
     * Log error message
     */
    public error(message: string, error?: unknown): void {
        let errorMessage = message;
        if (error instanceof Error) {
            errorMessage += `\n${error.message}\n${error.stack}`;
        } else if (error) {
            errorMessage += `\n${JSON.stringify(error)}`;
        }
        this.log(LogLevel.ERROR, errorMessage);
    }

    /**
     * Show output channel
     */
    public show(): void {
        this.outputChannel.show();
    }

    /**
     * Register a callback to receive log messages
     */
    public addLogCallback(callback: LogCallback): void {
        this.logCallbacks.push(callback);
    }

    /**
     * Remove a log callback
     */
    public removeLogCallback(callback: LogCallback): void {
        const index = this.logCallbacks.indexOf(callback);
        if (index > -1) {
            this.logCallbacks.splice(index, 1);
        }
    }

    /**
     * Clear all log callbacks
     */
    public clearLogCallbacks(): void {
        this.logCallbacks = [];
    }

    /**
     * Internal log method
     */
    private log(level: LogLevel, message: string, ...args: unknown[]): void {
        if (level < this.logLevel) {
            return;
        }

        const timestamp = new Date().toISOString();
        const levelStr = LogLevel[level];
        let logMessage = `[${timestamp}] [${levelStr}] ${message}`;

        if (args.length > 0) {
            logMessage += '\n' + args.map(arg => 
                typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
            ).join('\n');
        }

        this.outputChannel.appendLine(logMessage);

        // Notify callbacks
        for (const callback of this.logCallbacks) {
            try {
                callback(level, logMessage);
            } catch (error) {
                // Ignore callback errors
            }
        }

        // Also log to console in debug mode
        if (process.env.NODE_ENV === 'development') {
            console.log(logMessage);
        }
    }

    /**
     * Dispose resources
     */
    public dispose(): void {
        this.outputChannel.dispose();
    }
}
