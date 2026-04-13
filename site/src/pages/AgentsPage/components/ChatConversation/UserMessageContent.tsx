import { type FC, Fragment, useState } from "react";
import { cn } from "#/utils/cn";
import { decodeInlineTextAttachment } from "../../utils/fetchTextAttachment";
import { Message, MessageContent } from "../ChatElements";
import { FileReferenceChip } from "../ChatMessageInput/FileReferenceNode";
import {
	getAttachmentHref,
	getAttachmentName,
	ImageAttachmentButton,
	InlineTextAttachmentButton,
	type PreviewTextAttachment,
	TextAttachmentButton,
} from "./AttachmentBlocks";
import type {
	MessageDisplayState,
	UserFileRenderBlock,
	UserInlineRenderBlock,
} from "./messageHelpers";

/**
 * Inline text attachments ship with their full content embedded in the
 * message, but we still render the familiar "Pasted text" placeholder until
 * the user opens the preview so short-and-long attachments share a stable
 * visual height and the initial render doesn't leak the contents.
 */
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

const FileBlock: FC<{
	block: UserFileRenderBlock;
	onImageClick?: (src: string) => void;
	onTextFileClick?: (attachment: PreviewTextAttachment) => void;
}> = ({ block, onImageClick, onTextFileClick }) => {
	const src = getAttachmentHref(block);
	const displayName = getAttachmentName(block);

	if (block.media_type === "text/plain") {
		if (block.file_id) {
			return (
				<TextAttachmentButton
					fileId={block.file_id}
					fileName={displayName}
					onPreview={onTextFileClick}
				/>
			);
		}
		if (block.data != null) {
			return (
				<InlineTextDataAttachmentButton
					content={decodeInlineTextAttachment(block.data)}
					fileName={displayName}
					onPreview={onTextFileClick}
				/>
			);
		}
	}
	if (!block.media_type.startsWith("image/") || !src) {
		return null;
	}

	return (
		<ImageAttachmentButton
			src={src}
			ariaLabel="View image"
			onClick={onImageClick}
		/>
	);
};

const renderUserInlineBlock = (block: UserInlineRenderBlock, index: number) => {
	if (block.type === "response") {
		return <Fragment key={index}>{block.text}</Fragment>;
	}

	return (
		<FileReferenceChip
			key={index}
			fileName={block.file_name}
			startLine={block.start_line}
			endLine={block.end_line}
			className="mx-1"
		/>
	);
};

export const UserMessageContent: FC<{
	displayState: MessageDisplayState;
	markdown: string;
	isEditing?: boolean;
	fadeFromBottom?: boolean;
	onImageClick?: (src: string) => void;
	onTextFileClick?: (attachment: PreviewTextAttachment) => void;
}> = ({
	displayState,
	markdown,
	isEditing = false,
	fadeFromBottom = false,
	onImageClick,
	onTextFileClick,
}) => {
	return (
		<Message className="w-full max-w-none">
			<MessageContent
				className={cn(
					"rounded-lg border border-solid border-border-default bg-surface-secondary px-3 py-2 font-sans shadow-sm transition-shadow",
					isEditing &&
						"border-surface-secondary shadow-[0_0_0_2px_hsla(var(--border-warning),0.6)]",
					fadeFromBottom && "relative overflow-hidden",
				)}
				style={
					fadeFromBottom ? { maxHeight: "var(--clip-h, none)" } : undefined
				}
			>
				<div className="flex flex-col gap-1.5">
					{(displayState.hasUserMessageBody || displayState.hasFileBlocks) && (
						<div className="flex items-start gap-2">
							{displayState.hasUserMessageBody && (
								<span className="min-w-0 flex-1">
									{displayState.userInlineContent.length > 0
										? displayState.userInlineContent.map((block, index) =>
												renderUserInlineBlock(block, index),
											)
										: markdown || ""}
								</span>
							)}
						</div>
					)}
					{displayState.hasFileBlocks && (
						<div
							className={cn(
								displayState.hasUserMessageBody && "mt-2",
								"flex flex-wrap gap-2",
							)}
						>
							{displayState.userFileBlocks.map((block, index) => (
								<FileBlock
									key={`user-file-${block.file_id ?? index}`}
									block={block}
									onImageClick={onImageClick}
									onTextFileClick={onTextFileClick}
								/>
							))}
						</div>
					)}
					{fadeFromBottom && (
						<div
							className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 max-h-12"
							style={{
								opacity: "var(--fade-opacity, 0)",
								background:
									"linear-gradient(to top, hsl(var(--surface-secondary)), transparent)",
							}}
						/>
					)}
				</div>
			</MessageContent>
		</Message>
	);
};
