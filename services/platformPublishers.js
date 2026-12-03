const axios = require('axios');

// Uploads one image to LinkedIn and returns its asset URN, for use in a post.
// `image` is { data: base64, mimeType, alt }, as saved by the composer.
// Two steps: register the upload (LinkedIn returns an upload URL and the
// asset id), then send the bytes to that URL.
async function uploadLinkedInImage(account, image) {
    const register = await axios.post('https://api.linkedin.com/v2/assets?action=registerUpload', {
        registerUploadRequest: {
            recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
            owner: account.authorUrn,
            serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }]
        }
    }, {
        headers: {
            Authorization: `Bearer ${account.accessToken}`,
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0'
        }
    });

    const value = register.data?.value || {};
    const uploadUrl = value.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl;
    if (!uploadUrl || !value.asset) {
        throw new Error('LinkedIn did not return an image upload address.');
    }

    await axios.put(uploadUrl, Buffer.from(image.data, 'base64'), {
        headers: {
            Authorization: `Bearer ${account.accessToken}`,
            'Content-Type': image.mimeType || 'image/jpeg'
        },
        maxBodyLength: Infinity,
        maxContentLength: Infinity
    });

    return value.asset;
}

// Downloads the finished video and uploads it to LinkedIn. Returns the asset
// urn; LinkedIn still has to process it before it can be posted.
async function uploadLinkedInVideo(account, video) {
    const download = await axios.get(video.url, {
        responseType: 'arraybuffer',
        maxContentLength: Infinity,
        maxBodyLength: Infinity
    });

    const register = await axios.post('https://api.linkedin.com/v2/assets?action=registerUpload', {
        registerUploadRequest: {
            recipes: ['urn:li:digitalmediaRecipe:feedshare-video'],
            owner: account.authorUrn,
            serviceRelationships: [{ relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }]
        }
    }, {
        headers: {
            Authorization: `Bearer ${account.accessToken}`,
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0'
        }
    });

    const value = register.data?.value || {};
    const mechanism = value.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'] || {};
    if (!mechanism.uploadUrl || !value.asset) {
        throw new Error('LinkedIn did not return a video upload address.');
    }

    // The video upload address is pre-signed: no Authorization header.
    await axios.put(mechanism.uploadUrl, Buffer.from(download.data), {
        headers: { ...(mechanism.headers || {}), 'Content-Type': 'application/octet-stream' },
        maxBodyLength: Infinity,
        maxContentLength: Infinity
    });

    return value.asset;
}

// Has LinkedIn finished processing an uploaded video?
// Returns 'AVAILABLE', 'PROCESSING' or 'FAILED'.
async function linkedInAssetStatus(account, asset) {
    const id = String(asset || '').split(':').pop();
    const response = await axios.get(`https://api.linkedin.com/v2/assets/${encodeURIComponent(id)}`, {
        headers: {
            Authorization: `Bearer ${account.accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0'
        }
    });
    const statuses = (response.data?.recipes || []).map((recipe) => recipe.status);
    if (statuses.some((status) => status === 'CLIENT_ERROR' || status === 'SERVER_ERROR')) return 'FAILED';
    if (statuses.length && statuses.every((status) => status === 'AVAILABLE')) return 'AVAILABLE';
    return 'PROCESSING';
}

async function publishLinkedIn(account, queueItem) {
    if (!account.accessToken || !account.authorUrn) {
        throw new Error('LinkedIn publishing requires accessToken and authorUrn.');
    }

    const image = queueItem.metadata?.image;
    const shareContent = {
        shareCommentary: {
            text: queueItem.content
        },
        shareMediaCategory: 'NONE'
    };
    const video = queueItem.metadata?.video;
    if (video && video.asset && video.ready) {
        // A processed Video Studio video goes out with the post.
        shareContent.shareMediaCategory = 'VIDEO';
        shareContent.media = [{
            status: 'READY',
            media: video.asset,
            title: { text: String(queueItem.metadata?.articleTitle || queueItem.content || '').replace(/\s+/g, ' ').trim().slice(0, 100) }
        }];
    } else if (image && image.data) {
        const asset = await uploadLinkedInImage(account, image);
        shareContent.shareMediaCategory = 'IMAGE';
        shareContent.media = [{
            status: 'READY',
            media: asset,
            description: { text: String(image.alt || '').slice(0, 200) }
        }];
    }

    const payload = {
        author: account.authorUrn,
        lifecycleState: 'PUBLISHED',
        specificContent: {
            'com.linkedin.ugc.ShareContent': shareContent
        },
        visibility: {
            'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC'
        }
    };

    const response = await axios.post('https://api.linkedin.com/v2/ugcPosts', payload, {
        headers: {
            Authorization: `Bearer ${account.accessToken}`,
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0'
        }
    });

    return {
        providerId: response.headers['x-restli-id'] || response.data?.id || null,
        providerResponse: response.data || null
    };
}

// Adds a comment to one of the account's own posts (used for the
// "link in first comment" mode). `postUrn` is the id LinkedIn returned when
// the post was published.
async function commentOnLinkedInPost(account, postUrn, text) {
    if (!account.accessToken || !account.authorUrn || !postUrn) {
        throw new Error('LinkedIn commenting needs accessToken, authorUrn and the post id.');
    }

    const response = await axios.post(
        `https://api.linkedin.com/v2/socialActions/${encodeURIComponent(postUrn)}/comments`,
        { actor: account.authorUrn, object: postUrn, message: { text } },
        {
            headers: {
                Authorization: `Bearer ${account.accessToken}`,
                'Content-Type': 'application/json',
                'X-Restli-Protocol-Version': '2.0.0'
            }
        }
    );
    return response.data || null;
}

async function publishToPlatform(platform, account, queueItem) {
    if (platform !== 'linkedin') {
        throw new Error(`Unsupported platform: ${platform}. Only linkedin is enabled.`);
    }

    return publishLinkedIn(account, queueItem);
}

module.exports = {
    publishToPlatform,
    commentOnLinkedInPost,
    uploadLinkedInImage,
    uploadLinkedInVideo,
    linkedInAssetStatus
};
