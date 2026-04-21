import { DownloadIcon, FileIcon, FileTextIcon } from "lucide-react";
import { type FC, type ReactNode, useEffect, useRef, useState } from "react";
import { Spinner } from "#/components/Spinner/Spinner";
import { cn } from "#/utils/cn";
import {
	decodeInlineTextAttachment,
	fetchTextAttachmentContent,
	formatTextAttachmentPreview,
	getTextAttachmentErrorMessage,
} from "../../utils/fetchTextAttachment";
import { ImageThumbnail } from "../AgentChatInput";
import type { RenderBlock } from "./types";

export type PreviewTextAttachment = {
	content: string;
	fileName?: string;
};

type FileAttachmentBlock = Extract<RenderBlock, { type: "file" }>;

const ATTACHMENT_EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
	"application/json": "JSON",
	"application/octet-stream": "FILE",
	"application/pdf": "PDF",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation":
		"PPTX",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		"DOCX",
	"application/x-tar": "TAR",
	"application/zip": "ZIP",
	"text/csv": "CSV",
	"text/markdown": "MD",
	"text/plain": "TXT",
};

const isTextAttachmentMediaType = (mediaType: string): boolean => {
	return mediaType.startsWith("text/") || mediaType === "application/json";
};

const getAttachmentHref = (block: FileAttachmentBlock): string | null => {
	if (block.file_id) {
		return `/api/experimental/chats/files/${block.file_id}`;
	}
	if (block.data) {
		return `data:${block.media_type};base64,${block.data}`;
	}
	return null;
};

const getAttachmentName = (block: FileAttachmentBlock): string => {
	const name = block.name?.trim();
	if (name) {
		return name;
	}
	if (block.media_type.startsWith("image/")) {
		return "Attached image";
	}
	if (isTextAttachmentMediaType(block.media_type)) {
		return "Pasted text";
	}
	return "Attached file";
};

const getAttachmentExtension = (block: FileAttachmentBlock): string => {
	const name = getAttachmentName(block);
	const lastDot = name.lastIndexOf(".");
	if (lastDot > 0 && lastDot < name.length - 1) {
		return name
			.slice(lastDot + 1)
			.replace(/[^a-z0-9]/gi, "")
			.slice(0, 4)
			.toUpperCase();
	}
	const mappedExtension = ATTACHMENT_EXTENSION_BY_MEDIA_TYPE[block.media_type];
	if (mappedExtension) {
		return mappedExtension;
	}
	const subtype = block.media_type.split("/")[1] ?? "";
	if (subtype.endsWith("+json")) {
		return "JSON";
	}
	return subtype
		.replace(/[^a-z0-9]/gi, "")
		.slice(0, 4)
		.toUpperCase();
};

const DownloadOverlay: FC<{
	href: string;
	fileName: string;
}> = ({ href, fileName }) => (
	<a
		href={href}
		download={fileName}
		onClick={(event) => event.stopPropagation()}
		aria-label={`Download ${fileName}`}
		className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded bg-surface-primary/80 text-content-secondary shadow-sm backdrop-blur-sm transition-opacity hover:text-content-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-content-link"
	>
		<DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
	</a>
);

const AttachmentPreviewFrame: FC<{
	href: string | null;
	fileName: string;
	children: ReactNode;
}> = ({ href, fileName, children }) => {
	const [showDownload, setShowDownload] = useState(false);

	return (
		<div
			className="relative inline-flex flex-col items-start"
			onMouseEnter={() => setShowDownload(true)}
			onMouseLeave={() => setShowDownload(false)}
			onFocusCapture={() => setShowDownload(true)}
			onBlurCapture={(event) => {
				const related = event.relatedTarget;
				if (
					!(related instanceof Node) ||
					!event.currentTarget.contains(related)
				) {
					setShowDownload(false);
				}
			}}
		>
			{children}
			{href && showDownload ? (
				<DownloadOverlay href={href} fileName={fileName} />
			) : null}
		</div>
	);
};

const InlineTextAttachmentButton: FC<{
	content: string;
	fileName?: string;
	onPreview?: (attachment: PreviewTextAttachment) => void | Promise<void>;
	isPlaceholder?: boolean;
	icon?: ReactNode;
}> = ({ content, fileName, onPreview, isPlaceholder, icon }) => {
	return (
		<button
			type="button"
			aria-label="View text attachment"
			className="inline-flex h-16 max-w-sm items-center gap-2 rounded-md border-0 bg-surface-tertiary px-3 py-2 text-left transition-colors hover:bg-surface-quaternary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-content-link"
			onClick={(event) => {
				event.stopPropagation();
				void onPreview?.({ content, fileName });
			}}
		>
			{icon ?? (
				<FileTextIcon
					aria-hidden="true"
					className="size-icon-sm shrink-0 text-content-secondary"
				/>
			)}
			<span
				className={cn(
					"line-clamp-2 min-w-0 text-content-secondary",
					isPlaceholder ? "text-sm" : "font-mono text-xs",
				)}
			>
				{isPlaceholder ? content : formatTextAttachmentPreview(content)}
			</span>
		</button>
	);
};

const InlineTextDataAttachmentButton: FC<{
	content: string;
	fileName?: string;
	onPreview?: (attachment: PreviewTextAttachment) => void;
}> = ({ content, fileName, onPreview }) => {
	const [revealed, setRevealed] = useState(false);

	return (
		<InlineTextAttachmentButton
			content={revealed ? content : "Pasted text"}
			fileName={fileName}
			isPlaceholder={!revealed}
			onPreview={() => {
				setRevealed(true);
				onPreview?.({ content, fileName });
			}}
		/>
	);
};

const TextAttachmentButton: FC<{
	fileId: string;
	fileName?: string;
	frameHref?: string | null;
	onPreview?: (attachment: PreviewTextAttachment) => void | Promise<void>;
	showStatus?: boolean;
}> = ({ fileId, fileName, frameHref, onPreview, showStatus = false }) => {
	const [content, setContent] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const controllerRef = useRef<AbortController | null>(null);

	useEffect(() => {
		return () => controllerRef.current?.abort();
	}, []);

	const button = (
		<InlineTextAttachmentButton
			content={content ?? fileName ?? "Pasted text"}
			fileName={fileName}
			icon={
				showStatus && isLoading ? (
					<Spinner
						size="sm"
						loading
						className="shrink-0 text-content-secondary"
					/>
				) : undefined
			}
			isPlaceholder={content === null}
			onPreview={async () => {
				if (isLoading) {
					return;
				}
				if (content !== null) {
					setError(null);
					void onPreview?.({ content, fileName });
					return;
				}

				controllerRef.current?.abort();
				const controller = new AbortController();
				controllerRef.current = controller;
				setError(null);
				setIsLoading(true);

				let fetchedContent: string;
				try {
					fetchedContent = await fetchTextAttachmentContent(
						fileId,
						controller.signal,
					);
				} catch (error) {
					if (controllerRef.current === controller) {
						controllerRef.current = null;
					}
					setIsLoading(false);
					const errorMessage = getTextAttachmentErrorMessage(error);
					if (errorMessage === null) {
						return;
					}
					console.error("Failed to load text attachment:", error);
					setError(errorMessage);
					return;
				}

				if (controllerRef.current === controller) {
					controllerRef.current = null;
				}
				setIsLoading(false);
				setContent(fetchedContent);
				void onPreview?.({ content: fetchedContent, fileName });
			}}
		/>
	);

	const framedButton = frameHref ? (
		<AttachmentPreviewFrame
			href={frameHref}
			fileName={fileName ?? "Pasted text"}
		>
			{button}
		</AttachmentPreviewFrame>
	) : (
		button
	);

	return (
		<div className="flex flex-col items-start gap-1">
			{framedButton}
			{showStatus ? (
				isLoading ? (
					<span
						role="status"
						aria-live="polite"
						className="text-xs text-content-secondary"
					>
						Loading attachment preview…
					</span>
				) : error ? (
					<span role="alert" className="text-xs text-content-destructive">
						{error}
					</span>
				) : null
			) : null}
		</div>
	);
};

const ImageAttachmentButton: FC<{
	src: string;
	displayName: string;
	onClick?: (src: string) => void;
}> = ({ src, displayName, onClick }) => {
	return (
		<button
			type="button"
			aria-label={`View ${displayName}`}
			className="inline-block rounded-md border-0 bg-transparent p-0"
			onClick={(event) => {
				event.stopPropagation();
				onClick?.(src);
			}}
		>
			<ImageThumbnail
				previewUrl={src}
				name={displayName}
				className="cursor-pointer transition-opacity hover:opacity-80"
			/>
		</button>
	);
};

const FileCard: FC<{
	block: FileAttachmentBlock;
	href: string;
}> = ({ block, href }) => {
	const displayName = getAttachmentName(block);
	const extension = getAttachmentExtension(block);
	const extensionBadge = extension ? (
		<span className="text-[10px] font-semibold tracking-wide text-content-secondary">
			{extension}
		</span>
	) : (
		<FileIcon aria-hidden="true" className="h-4 w-4 text-content-secondary" />
	);

	return (
		<a
			href={href}
			download={displayName}
			onClick={(event) => event.stopPropagation()}
			aria-label={`Download ${displayName}`}
			className="inline-flex h-16 max-w-sm items-center gap-3 rounded-md border border-solid border-border-default bg-surface-tertiary px-3 py-2 no-underline transition-colors hover:bg-surface-quaternary"
		>
			<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-surface-secondary">
				{extensionBadge}
			</div>
			<div className="min-w-0 flex-1">
				<div className="truncate text-sm text-content-primary">
					{displayName}
				</div>
				<div className="text-xs text-content-secondary">Download file</div>
			</div>
			<DownloadIcon
				aria-hidden="true"
				className="h-4 w-4 shrink-0 text-content-secondary"
			/>
		</a>
	);
};

export const AttachmentBlock: FC<{
	block: FileAttachmentBlock;
	onImageClick?: (src: string) => void;
	onTextFileClick?: (attachment: PreviewTextAttachment) => void;
	framePreview?: boolean;
	showTextStatus?: boolean;
}> = ({
	block,
	onImageClick,
	onTextFileClick,
	framePreview = false,
	showTextStatus = false,
}) => {
	const href = getAttachmentHref(block);
	const displayName = getAttachmentName(block);

	if (isTextAttachmentMediaType(block.media_type)) {
		if (block.file_id) {
			return (
				<TextAttachmentButton
					fileId={block.file_id}
					fileName={displayName}
					frameHref={framePreview ? href : undefined}
					onPreview={onTextFileClick}
					showStatus={showTextStatus}
				/>
			);
		}
		if (block.data == null) {
			return null;
		}
		const button = (
			<InlineTextDataAttachmentButton
				content={decodeInlineTextAttachment(block.data)}
				fileName={displayName}
				onPreview={onTextFileClick}
			/>
		);
		return framePreview && href ? (
			<AttachmentPreviewFrame href={href} fileName={displayName}>
				{button}
			</AttachmentPreviewFrame>
		) : (
			button
		);
	}

	if (block.media_type.startsWith("image/")) {
		if (!href) {
			return null;
		}
		const button = (
			<ImageAttachmentButton
				src={href}
				displayName={displayName}
				onClick={onImageClick}
			/>
		);
		return framePreview ? (
			<AttachmentPreviewFrame href={href} fileName={displayName}>
				{button}
			</AttachmentPreviewFrame>
		) : (
			button
		);
	}

	if (!href) {
		return null;
	}

	return <FileCard block={block} href={href} />;
};
